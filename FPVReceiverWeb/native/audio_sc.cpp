// FPV Receiver for Mac: an analog VTX's audio subcarrier (audio_sc.h). GPL-2.0.
#include "audio_sc.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <sstream>

namespace fpvmac {

// ---- FloatRing ----

FloatRing::FloatRing(size_t capacity) {
  size_t c = 1;
  while (c < capacity) c <<= 1;
  _buf.assign(c, 0.f);
  _mask = c - 1;
}

size_t FloatRing::write(const float *x, size_t n) {
  const uint64_t w = _w.load(std::memory_order_relaxed), r = _r.load(std::memory_order_acquire);
  const size_t room = _buf.size() - static_cast<size_t>(w - r);
  const size_t m = std::min(n, room);
  for (size_t i = 0; i < m; i++) _buf[(w + i) & _mask] = x[i];
  _w.store(w + m, std::memory_order_release);
  if (m < n) _dropped.fetch_add(n - m, std::memory_order_relaxed);
  return m;
}

size_t FloatRing::read(float *out, size_t n) {
  const uint64_t r = _r.load(std::memory_order_relaxed), w = _w.load(std::memory_order_acquire);
  const size_t m = std::min(n, static_cast<size_t>(w - r));
  for (size_t i = 0; i < m; i++) out[i] = _buf[(r + i) & _mask];
  _r.store(r + m, std::memory_order_release);
  return m;
}

size_t FloatRing::available() const {
  return static_cast<size_t>(_w.load(std::memory_order_acquire) - _r.load(std::memory_order_relaxed));
}

size_t FloatRing::skip(size_t n) {
  const uint64_t r = _r.load(std::memory_order_relaxed), w = _w.load(std::memory_order_acquire);
  const size_t m = std::min(n, static_cast<size_t>(w - r));
  _r.store(r + m, std::memory_order_release);
  return m;
}

// ---- DecimFir ----

template <class T>
void DecimFir<T>::init(std::vector<float> taps, int decim) {
  _taps = std::move(taps);
  _d = decim;
  reset();
}

template <class T>
void DecimFir<T>::reset() {
  _buf.assign(_taps.size() - 1, T{});
  _next = _taps.size() - 1;
}

namespace {
// sum of p[k] * t[k] (taps symmetric: no need to reverse), in four lanes so that it vectorises
inline float dot(const float *p, const float *t, size_t n) {
  float a0 = 0, a1 = 0, a2 = 0, a3 = 0;
  size_t k = 0;
  for (; k + 4 <= n; k += 4) a0 += p[k] * t[k], a1 += p[k + 1] * t[k + 1], a2 += p[k + 2] * t[k + 2], a3 += p[k + 3] * t[k + 3];
  for (; k < n; k++) a0 += p[k] * t[k];
  return (a0 + a1) + (a2 + a3);
}
inline std::complex<float> dot(const std::complex<float> *p, const float *t, size_t n) {
  float r0 = 0, i0 = 0, r1 = 0, i1 = 0;
  size_t k = 0;
  for (; k + 2 <= n; k += 2) {
    r0 += p[k].real() * t[k], i0 += p[k].imag() * t[k];
    r1 += p[k + 1].real() * t[k + 1], i1 += p[k + 1].imag() * t[k + 1];
  }
  for (; k < n; k++) r0 += p[k].real() * t[k], i0 += p[k].imag() * t[k];
  return {r0 + r1, i0 + i1};
}
}  // namespace

template <class T>
void DecimFir<T>::push(const T *x, size_t n, std::vector<T> &out) {
  _buf.insert(_buf.end(), x, x + n);
  const size_t L = _taps.size();
  const float *tp = _taps.data();
  while (_next < _buf.size()) {
    const T *p = &_buf[_next - (L - 1)];
    out.push_back(dot(p, tp, L));
    _next += _d;
  }
  const size_t keep_from = _buf.size() - (L - 1);
  _next -= keep_from;
  _buf.erase(_buf.begin(), _buf.begin() + static_cast<std::ptrdiff_t>(keep_from));
}

template class DecimFir<std::complex<float>>;
template class DecimFir<float>;

// ---- filters ----

namespace {

// Windowed-sinc low-pass (Blackman), cutoff fc at fs, n taps (odd), unit gain at 0 Hz.
std::vector<float> lowpass(double fc, double fs, int n) {
  std::vector<float> h(n);
  const double m = (n - 1) / 2.0;
  double sum = 0;
  for (int i = 0; i < n; i++) {
    const double x = i - m;
    const double s = x == 0 ? 2 * fc / fs : std::sin(2 * M_PI * fc / fs * x) / (M_PI * x);
    const double w = 0.42 - 0.5 * std::cos(2 * M_PI * i / (n - 1)) + 0.08 * std::cos(4 * M_PI * i / (n - 1));
    h[i] = static_cast<float>(s * w);
    sum += h[i];
  }
  for (auto &v : h) v = static_cast<float>(v / sum);
  return h;
}

// Three boxcars of length d one after the other (a CIC filter's shape, as an FIR): nulls on every multiple of fs/d,
// so nothing folds onto 0 Hz when decimating by d.
std::vector<float> cic3(int d) {
  std::vector<double> a(1, 1.0);
  for (int stage = 0; stage < 3; stage++) {
    std::vector<double> b(a.size() + d - 1, 0.0);
    for (size_t i = 0; i < a.size(); i++)
      for (int k = 0; k < d; k++) b[i + k] += a[i];
    a.swap(b);
  }
  double sum = 0;
  for (double v : a) sum += v;
  std::vector<float> h(a.size());
  for (size_t i = 0; i < a.size(); i++) h[i] = static_cast<float>(a[i] / sum);
  return h;
}

void fft(std::vector<std::complex<float>> &x) {
  const size_t n = x.size();
  for (size_t i = 1, j = 0; i < n; i++) {
    size_t bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) std::swap(x[i], x[j]);
  }
  for (size_t len = 2; len <= n; len <<= 1) {
    const double a = -2 * M_PI / static_cast<double>(len);
    const std::complex<float> wl(static_cast<float>(std::cos(a)), static_cast<float>(std::sin(a)));
    for (size_t i = 0; i < n; i += len) {
      std::complex<float> w(1, 0);
      for (size_t k = 0; k < len / 2; k++) {
        const std::complex<float> u = x[i + k], v = x[i + k + len / 2] * w;
        x[i + k] = u + v;
        x[i + k + len / 2] = u - v;
        w *= wl;
      }
    }
  }
}

constexpr int kD1 = 10, kD2 = 8, kD3 = 5;      // 20 MS/s -> 2 MS/s -> 250 kS/s -> 50 kS/s
constexpr size_t kFft = 16384;                  // the detector's FFT (1.2 kHz bins at 20 MS/s)
constexpr double kDeemphUs = 50;                // de-emphasis time constant
constexpr double kOnDb = 8, kOffDb = 5;         // squelch: open above, close below (subcarrier over its noise)

}  // namespace

// ---- AudioSubcarrier ----

AudioSubcarrier::AudioSubcarrier() {
  _s1.init(cic3(kD1), kD1);
  _s2.init(lowpass(110e3, 2e6, 97), kD2);
  _s3.init(lowpass(15e3, 250e3, 63), kD3);
  retune(_sc);
}

void AudioSubcarrier::configure(double subcarrier_mhz, double ref_khz) {
  _want = subcarrier_mhz > 0 ? subcarrier_mhz * 1e6 : 0;
  _ref = ref_khz > 0 ? ref_khz * 1e3 : 25e3;
  if (_want > 0 && _want != _sc) retune(_want);
}

void AudioSubcarrier::retune(double sc_hz) {
  _sc = sc_hz;
  const double a = -2 * M_PI * _sc / _fs;
  _step = std::complex<double>(std::cos(a), std::sin(a));
  _osc = 1;
  _s1.reset();
  _s2.reset();
  _s3.reset();
  _prev = 0;
}

void AudioSubcarrier::process(const float *x, size_t n, double fs, bool gap, std::vector<float> &out) {
  if (fs != _fs) {
    _fs = fs;
    retune(_sc);
  }
  (void)gap;
  // the detector's input
  for (size_t i = 0; i < n && _grab.size() < kFft; i++) _grab.push_back(x[i]);
  _since += n;
  if (_grab.size() >= kFft && _since >= static_cast<size_t>(_fs / 2)) {
    detect();
    _grab.clear();
    _since = 0;
  }
  // 1. the subcarrier to 0 Hz
  // (the oscillator in float, steps of 1024 from a double one: exact enough, and four times quicker)
  _mixed.resize(n);
  const std::complex<float> st(static_cast<float>(_step.real()), static_cast<float>(_step.imag()));
  for (size_t i0 = 0; i0 < n; i0 += 1024) {
    std::complex<float> o(static_cast<float>(_osc.real()), static_cast<float>(_osc.imag()));
    const size_t i1 = std::min(n, i0 + 1024);
    for (size_t i = i0; i < i1; i++) {
      _mixed[i] = std::complex<float>(x[i] * o.real(), x[i] * o.imag());
      const float r = o.real() * st.real() - o.imag() * st.imag(), im = o.real() * st.imag() + o.imag() * st.real();
      o = std::complex<float>(r, im);
    }
    _osc *= std::pow(_step, static_cast<double>(i1 - i0));
    _osc /= std::abs(_osc);
  }
  // 2. down to 250 kS/s
  _a.clear();
  _s1.push(_mixed.data(), n, _a);
  _b.clear();
  _s2.push(_a.data(), _a.size(), _b);
  // 3. its frequency: the sound
  const double fs2 = _fs / (kD1 * kD2);
  const float k = static_cast<float>(fs2 / (2 * M_PI) / _ref);
  const float de = static_cast<float>(1 - std::exp(-1.0 / (fs2 * kDeemphUs * 1e-6)));
  const float dc = static_cast<float>(1 - std::exp(-2 * M_PI * 20 / fs2));  // 20 Hz
  _c.resize(_b.size());
  for (size_t i = 0; i < _b.size(); i++) {
    const std::complex<float> z = _b[i] * std::conj(_prev);
    _prev = _b[i];
    float v = std::atan2(z.imag(), z.real()) * k;
    _deemph += de * (v - _deemph);
    _dc += dc * (_deemph - _dc);
    _c[i] = _deemph - _dc;
  }
  // 4. 50 kS/s, then 48 kHz
  _d.clear();
  _s3.push(_c.data(), _c.size(), _d);
  bool active;
  {
    std::lock_guard<std::mutex> l(_m);
    active = _active;
  }
  const double step = (_fs / (kD1 * kD2 * kD3)) / kOutRate;
  for (float s1 : _d) {
    while (_rs_pos < 1) {
      float v = _rs_prev + (s1 - _rs_prev) * static_cast<float>(_rs_pos);
      v = std::clamp(v, -1.f, 1.f);
      out.push_back(active ? v : 0.f);
      _rs_pos += step;
    }
    _rs_pos -= 1;
    _rs_prev = s1;
  }
}

void AudioSubcarrier::detect() {
  std::vector<std::complex<float>> f(kFft);
  for (size_t i = 0; i < kFft; i++) {
    const double w = 0.5 - 0.5 * std::cos(2 * M_PI * i / (kFft - 1));  // Hann
    f[i] = std::complex<float>(static_cast<float>(_grab[i] * w), 0);
  }
  fft(f);
  const double bin = _fs / kFft;
  auto band = [&](double lo, double hi) {
    const size_t a = static_cast<size_t>(std::max(0.0, lo / bin)), b = std::min(kFft / 2, static_cast<size_t>(hi / bin));
    double s = 0;
    for (size_t i = a; i <= b; i++) s += std::norm(f[i]);
    return std::make_pair(s, static_cast<double>(b - a + 1));
  };
  double snr[4];
  for (int c = 0; c < 4; c++) {
    const double sc = kCandidatesMhz[c] * 1e6;
    const auto [sig, ns] = band(sc - 60e3, sc + 60e3);
    const auto [n1, c1] = band(sc - 450e3, sc - 250e3);
    const auto [n2, c2] = band(sc + 250e3, sc + 450e3);
    const double noise = (n1 + n2) / (c1 + c2) * ns;
    snr[c] = 10 * std::log10(std::max(sig, 1e-30) / std::max(noise, 1e-30));
  }
  int best = 0;
  for (int c = 1; c < 4; c++)
    if (snr[c] > snr[best]) best = c;
  int now = 0;
  for (int c = 0; c < 4; c++)
    if (std::fabs(kCandidatesMhz[c] * 1e6 - _sc) < 1e3) now = c;
  // Auto: move to another subcarrier when it is clearly there and the one in use is not, twice in a row
  if (_want == 0 && best != now && snr[best] > kOnDb && snr[now] < kOffDb) {
    if (++_better >= 2) {
      retune(kCandidatesMhz[best] * 1e6);
      now = best;
      _better = 0;
    }
  } else {
    _better = 0;
  }
  std::lock_guard<std::mutex> l(_m);
  for (int c = 0; c < 4; c++) _found_db[c] = snr[c];
  _snr_db = snr[now];
  _active = _active ? _snr_db > kOffDb : _snr_db > kOnDb;
}

std::string AudioSubcarrier::status_json() const {
  std::lock_guard<std::mutex> l(_m);
  std::ostringstream o;
  o << "{\"active\":" << (_active ? "true" : "false") << ",\"subcarrier_mhz\":" << _sc / 1e6
    << ",\"auto\":" << (_want == 0 ? "true" : "false") << ",\"snr_db\":" << (std::isfinite(_snr_db) ? _snr_db : 0)
    << ",\"found\":[";
  for (int c = 0; c < 4; c++)
    o << (c ? "," : "") << "{\"mhz\":" << kCandidatesMhz[c] << ",\"snr_db\":"
      << (std::isfinite(_found_db[c]) ? _found_db[c] : 0) << "}";
  o << "]}";
  return o.str();
}

}  // namespace fpvmac
