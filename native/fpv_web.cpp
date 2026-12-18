// FPV Receiver (web): the page's side of the radio, compiled to WebAssembly. Built on fpvDROID's web version
// (web/fpvdroid_web.cpp, GPL-2.0): fpvDROID's Radio runs on pthreads; libusb reaches the adapter over WebUSB. This adds
// the spectrum sweep, the picture and signal settings, and the sound of an analog VTX with a microphone (its FM audio
// subcarrier, audio_sc.h).
//
// A dedicated worker (site/worker.js) hosts this module. libusb forwards the threads' USB calls to the module's main
// thread (the worker's), which must never block: the exports below only queue work. Events, pictures and sound go to
// the worker with MAIN_THREAD_ASYNC_EM_ASM.
//
// Commands (one line of text each), every one answered by a "reply" event:
//   usb3                       switch an 8812BU at USB 2 to USB 3 (it re-enumerates); text = wifi-sdr's result name
//   open                       bring the adapter up (~3 s); watches go at 20 MS/s (WebUSB cannot carry 40)
//   close | idle
//   scan [MHZ]                 scan, then watch MHZ if found (or anyway), else the strongest
//   watch MHZ                  analog (HDZero needs 40 MS/s, which WebUSB cannot carry)
//   sweep LO HI                the spectrum over LO..HI MHz, pass after pass ("spectrum" events)
//   picture COMB SMOOTH STRIPS 0/1 each; STRIPS: low latency (the picture in strips as it is drawn)
//   diversity N                0 antenna A, 1 combine, 2 the better
//   gain DB                    < 0: automatic
//   audio ON SC_MHZ REF_KHZ    the sound: 0/1, subcarrier (0: Auto), full-scale deviation
//   test RATE_SEL SECS         stream test (?debug)
// Events: {"ev":"reply",...}, {"ev":"status",...} (2 Hz, with "audio" and, while sweeping, "spectrum").
// Pictures: Module.onFrame(rgba lines y0..y1, w, h, y0, y1, finished, ts); sound: Module.onAudio(float32 48 kHz mono, ts).
#include <emscripten.h>
#include <emscripten/threading.h>
#include <libusb.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "audio_sc.h"
#include "radio.h"
#include "receiver.h"
#include "usbmode.h"

namespace {

std::unique_ptr<kp::Radio> g_radio;
std::mutex g_m;
std::condition_variable g_cv;
std::deque<std::string> g_cmds;
std::atomic<bool> g_frame_busy{false};
std::atomic<uint64_t> g_sent{0}, g_skipped{0};
std::atomic<double> g_sweep_lo{0}, g_sweep_hi{0};

// the sound: the discriminator's output (DSP thread) -> tap -> the audio thread -> the page
std::atomic<bool> g_audio_on{true};
std::atomic<double> g_tap_fs{20e6};
fpvmac::FloatRing g_tap(1u << 22);
fpvmac::AudioSubcarrier g_sc;
std::mutex g_sc_m;

void to_page(const std::string &json) {
  char *p = strdup(json.c_str());
  MAIN_THREAD_ASYNC_EM_ASM({ Module.onEvent(UTF8ToString($0)); _free($0); }, p);
}

std::string jstr(const std::string &s) {
  std::string o = "\"";
  for (char c : s) {
    if (c == '"' || c == '\\') o += '\\';
    if (static_cast<unsigned char>(c) < 0x20) continue;
    o += c;
  }
  return o + "\"";
}

void reply(const std::string &cmd, bool ok, const std::string &text) {
  to_page("{\"ev\":\"reply\",\"cmd\":" + jstr(cmd) + ",\"ok\":" + (ok ? "true" : "false") + ",\"text\":" +
          jstr(text) + "}");
}

// Decoder thread. Low latency (on by default, "picture ... STRIPS"): the decoder hands over each field in strips of
// ~2 ms of lines as they are drawn, and they go to the page at once, so the top of the picture is on screen about a
// field sooner than with whole pictures. The lines are kept here (g_pic) and what changed goes to the page: one
// message in flight (the page acks after painting); what comes meanwhile is gathered and goes with the next one.
std::atomic<bool> g_strips{true};
std::vector<uint8_t> g_pic;  // the picture as the page should have it (decode thread)
int g_pw = 0, g_ph = 0, g_dlo = 0, g_dhi = 0;
bool g_dfin = false;
void on_frame(const kp::Frame &f) {
  if (f.width != g_pw || f.height != g_ph) {
    g_pw = f.width;
    g_ph = f.height;
    g_pic.assign(static_cast<size_t>(g_pw) * g_ph * 4, 0);
    g_dlo = 0;
    g_dhi = 0;
  }
  // the lines new with this frame (with whole pictures: all of them)
  int lo = std::clamp(f.y0, 0, g_ph), hi = std::clamp(f.y1, 0, g_ph);
  if (!g_strips.load(std::memory_order_relaxed) || hi <= lo) {
    lo = 0;
    hi = g_ph;
  }
  f.copy_rows(g_pic.data(), lo, hi);
  if (g_dhi <= g_dlo) {
    g_dlo = lo;
    g_dhi = hi;
  } else {
    g_dlo = std::min(g_dlo, lo);
    g_dhi = std::max(g_dhi, hi);
  }
  g_dfin = g_dfin || f.finished();
  if (g_frame_busy.exchange(true)) {
    g_skipped++;
    return;
  }
  const size_t stride = static_cast<size_t>(g_pw) * 4, n = (g_dhi - g_dlo) * stride;
  auto *p = static_cast<uint32_t *>(std::malloc(n));
  const auto *s = reinterpret_cast<const uint32_t *>(g_pic.data() + g_dlo * stride);
  for (size_t i = 0; i < n / 4; i++) p[i] = s[i] | 0xff000000u;  // RGBX -> opaque RGBA
  g_sent++;
  // Date.now(): the same clock on every thread and on the page (performance.now() is per thread)
  MAIN_THREAD_ASYNC_EM_ASM({ Module.onFrame(HEAPU8.slice($0, $0 + $1 * ($4 - $3) * 4), $1, $2, $3, $4, $5, $6);
                             _free($0); },
                           p, g_pw, g_ph, g_dlo, g_dhi, g_dfin ? 1 : 0, emscripten_date_now());
  g_dlo = g_dhi = 0;
  g_dfin = false;
}

// The audio thread: what the tap gathered, through the subcarrier decoder, to the page in pieces of about 20 ms.
void audio_loop() {
  std::vector<float> in(1 << 16), out, piece;
  piece.reserve(4096);
  for (;;) {
    const size_t n = g_tap.read(in.data(), in.size());
    if (n == 0) {
      std::this_thread::sleep_for(std::chrono::milliseconds(3));
      continue;
    }
    out.clear();
    {
      std::lock_guard<std::mutex> l(g_sc_m);
      g_sc.process(in.data(), n, g_tap_fs.load(std::memory_order_relaxed), false, out);
    }
    piece.insert(piece.end(), out.begin(), out.end());
    if (piece.size() >= 960) {
      auto *p = static_cast<float *>(std::malloc(piece.size() * sizeof(float)));
      std::memcpy(p, piece.data(), piece.size() * sizeof(float));
      MAIN_THREAD_ASYNC_EM_ASM({ Module.onAudio(HEAPF32.slice($0 >> 2, ($0 >> 2) + $1), $2); _free($0); }, p,
                               static_cast<int>(piece.size()), emscripten_date_now());
      piece.clear();
    }
  }
}

std::string port_path(libusb_device *d) {
  uint8_t ports[8];
  const int n = libusb_get_port_numbers(d, ports, 8);
  std::string s;
  for (int i = 0; i < n; i++) s += (i ? "." : "") + std::to_string(ports[i]);
  return s;
}

// The 8812BU enumerates at USB 2 after a plug; streaming needs USB 3. Find the paired one and switch it.
std::string usb3() {
  libusb_context *ctx = nullptr;
  if (libusb_init(&ctx) != 0) return "Failed: libusb_init";
  libusb_device **list = nullptr;
  const ssize_t n = libusb_get_device_list(ctx, &list);
  int bus = -1, speed = 0;
  std::string port;
  for (ssize_t i = 0; i < n; i++) {
    libusb_device_descriptor dd{};
    if (libusb_get_device_descriptor(list[i], &dd) == 0 &&
        wsdr::realtek_pid(dd.idVendor, dd.idProduct) == wsdr::kPid8812bu) {
      bus = libusb_get_bus_number(list[i]);
      port = port_path(list[i]);
      speed = libusb_get_device_speed(list[i]);
      break;
    }
  }
  if (list) libusb_free_device_list(list, 1);
  libusb_exit(ctx);
  if (bus < 0) return "NotFound";
  if (speed >= LIBUSB_SPEED_SUPER) return "NotNeeded";
  std::string detail;
  const auto r = wsdr::request_usb3(wsdr::kPid8812bu, bus, port, &detail);
  return std::string(wsdr::usb3_switch_name(r)) + (detail.empty() ? "" : ": " + detail);
}

void run(const std::string &line) {
  std::istringstream in(line);
  std::string op;
  in >> op;
  try {
    if (op == "usb3") {
      reply(op, true, usb3());
    } else if (op == "open") {
      g_radio->open(-1);
      g_radio->set_watch_rate(2);
      reply(op, true, g_radio->superspeed() ? "USB 3" : "USB 2");
    } else if (op == "close") {
      g_sweep_lo = g_sweep_hi = 0;
      g_radio->close();
      reply(op, true, "closed");
    } else if (op == "idle") {
      g_sweep_lo = g_sweep_hi = 0;
      g_radio->idle();
      reply(op, true, "idle");
    } else if (op == "scan") {
      double mhz = 0;
      in >> mhz;
      g_sweep_lo = g_sweep_hi = 0;
      g_radio->scan(mhz * 1e6);
      reply(op, true, "scanning");
    } else if (op == "watch") {
      double mhz = 0;
      in >> mhz;
      g_sweep_lo = g_sweep_hi = 0;
      g_radio->watch(mhz * 1e6);
      reply(op, true, "watching");
    } else if (op == "sweep") {
      double lo = 5340, hi = 5955;
      in >> lo >> hi;
      g_sweep_lo = lo;
      g_sweep_hi = hi;
      g_radio->sweep(lo * 1e6, hi * 1e6);
      reply(op, true, "sweeping");
    } else if (op == "picture") {
      int comb = 1, smooth = 1, strips = 1;
      in >> comb >> smooth >> strips;
      kp::PictureOpts p;
      p.comb = comb != 0;
      p.smooth_lines = smooth != 0;
      p.strips = strips != 0;
      g_strips = p.strips;
      g_radio->set_picture(p);
      reply(op, true, "ok");
    } else if (op == "diversity") {
      int d = 1;
      in >> d;
      g_radio->set_diversity(d == 1 ? kp::Diversity::Combine : d == 2 ? kp::Diversity::Best : kp::Diversity::Off);
      reply(op, true, "ok");
    } else if (op == "gain") {
      double db = -1;
      in >> db;
      const bool again = g_radio->set_gain(db);
      reply(op, true, again ? "rewatch" : "ok");
    } else if (op == "audio") {
      int on = 1;
      double sc = 0, ref = 25;
      in >> on >> sc >> ref;
      g_audio_on = on != 0;
      std::lock_guard<std::mutex> l(g_sc_m);
      g_sc.configure(sc, ref);
      reply(op, true, "ok");
    } else if (op == "test") {
      int r = 2;
      double secs = 20;
      in >> r >> secs;
      g_radio->stream_test(r, secs);
      reply(op, true, "stream test started");
    } else {
      reply(op, false, "unknown command");
    }
  } catch (const std::exception &e) {
    reply(op, false, e.what());
  }
}

}  // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE void kp_init() {
  if (g_radio) return;
  g_radio = std::make_unique<kp::Radio>(on_frame);
  kp::PictureOpts p;
  p.comb = true;
  p.smooth_lines = true;
  p.strips = true;  // low latency: the picture in strips (on_frame)
  g_radio->set_picture(p);
  g_radio->set_demod_tap([](const float *mhz, size_t n, double fs, bool) {
    if (!g_audio_on.load(std::memory_order_relaxed)) return;
    g_tap_fs.store(fs, std::memory_order_relaxed);
    g_tap.write(mhz, n);
  });
  std::thread(audio_loop).detach();
  std::thread([] {
    for (;;) {
      std::unique_lock<std::mutex> l(g_m);
      g_cv.wait(l, [] { return !g_cmds.empty(); });
      const std::string c = std::move(g_cmds.front());
      g_cmds.pop_front();
      l.unlock();
      run(c);
    }
  }).detach();
  std::thread([] {
    for (;;) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      std::string audio = g_sc.status_json();
      audio.insert(1, std::string("\"enabled\":") + (g_audio_on ? "true" : "false") + ",\"dropped\":" +
                          std::to_string(g_tap.dropped()) + ",");
      std::string ev = "{\"ev\":\"status\",\"t\":" + std::to_string(emscripten_date_now()) + ",\"sent\":" +
                       std::to_string(g_sent.load()) + ",\"skipped\":" + std::to_string(g_skipped.load()) +
                       ",\"audio\":" + audio + ",\"st\":" + g_radio->status_json();
      const double lo = g_sweep_lo, hi = g_sweep_hi;
      if (hi > lo) ev += ",\"spectrum\":" + g_radio->spectrum_json(lo * 1e6, hi * 1e6);
      to_page(ev + "}");
    }
  }).detach();
}

EMSCRIPTEN_KEEPALIVE void kp_cmd(const char *line) {
  {
    std::lock_guard<std::mutex> l(g_m);
    g_cmds.emplace_back(line);
  }
  g_cv.notify_one();
}

// The page painted the last frame.
EMSCRIPTEN_KEEPALIVE void kp_frame_ack() { g_frame_busy = false; }

}  // extern "C"
