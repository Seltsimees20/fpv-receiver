// FPV Receiver for Mac: the audio of an analog VTX with a microphone. Such a VTX puts its sound on an FM subcarrier
// (6.5 MHz on most, some 6.0 or 5.5) above the video, inside the FM signal: after fpvDROID's discriminator (the
// carrier's frequency, 20 MS/s) it is a small 6.5 MHz carrier whose own frequency follows the sound.
//
// AudioSubcarrier takes the discriminator's output and gives 48 kHz mono sound:
//   mix the subcarrier to 0 Hz -> CIC-shaped FIR /10 (2 MS/s) -> low-pass FIR /8 (250 kS/s) -> FM discriminator ->
//   de-emphasis, DC block -> low-pass FIR /5 (50 kS/s) -> linear resampler to 48 kHz.
// Twice a second an FFT of the input looks at each usual subcarrier frequency for a carrier above the noise around it:
// that picks the subcarrier (Auto) and mutes the sound when there is none (squelch), so a VTX without a microphone, or
// a lost signal, stays quiet instead of hissing.
// GPL-2.0.
#pragma once
#include <atomic>
#include <complex>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

namespace fpvmac {

// A single-producer, single-consumer ring of floats (lock-free): one thread writes, one reads.
class FloatRing {
public:
  explicit FloatRing(size_t capacity);
  size_t write(const float *x, size_t n);  // what fitted (the rest is dropped and counted)
  size_t read(float *out, size_t n);
  size_t available() const;
  size_t skip(size_t n);                   // reader side: drop the oldest n
  uint64_t dropped() const { return _dropped.load(std::memory_order_relaxed); }

private:
  std::vector<float> _buf;
  size_t _mask;
  std::atomic<uint64_t> _w{0}, _r{0}, _dropped{0};
};

// A decimating FIR filter (symmetric taps), over a stream given chunk by chunk.
template <class T>
class DecimFir {
public:
  void init(std::vector<float> taps, int decim);
  void push(const T *x, size_t n, std::vector<T> &out);
  void reset();

private:
  std::vector<float> _taps;
  int _d = 1;
  std::vector<T> _buf;
  size_t _next = 0;
};

class AudioSubcarrier {
public:
  static constexpr double kOutRate = 48000;
  static constexpr double kCandidatesMhz[] = {5.5, 6.0, 6.5, 6.8};

  AudioSubcarrier();
  // subcarrier_mhz 0: Auto (the one found); ref_khz: the deviation that is full scale (sound at +-1.0)
  void configure(double subcarrier_mhz, double ref_khz);
  // The discriminator's output (MHz) at fs; appends 48 kHz sound to out. gap: samples were lost before these.
  void process(const float *mhz, size_t n, double fs, bool gap, std::vector<float> &out);
  // {"active":true,"subcarrier_mhz":6.5,"auto":true,"snr_db":21.3,"found":[{"mhz":6.5,"snr_db":21.3},...]}
  std::string status_json() const;

private:
  void retune(double sc_hz);
  void detect();

  double _fs = 20e6;
  double _sc = 6.5e6;           // the subcarrier mixed down
  double _want = 0;             // asked for (0: Auto)
  double _ref = 25e3;           // full-scale deviation, Hz
  std::complex<double> _osc{1, 0}, _step{1, 0};
  DecimFir<std::complex<float>> _s1, _s2;
  DecimFir<float> _s3;
  std::vector<std::complex<float>> _mixed, _a, _b;
  std::vector<float> _c, _d;
  std::complex<float> _prev{0, 0};
  float _deemph = 0, _dc = 0, _rs_prev = 0;
  double _rs_pos = 0;
  // the detector: the input gathered for the next FFT
  std::vector<float> _grab;
  size_t _since = 0;
  mutable std::mutex _m;        // what the status reads
  bool _active = false;
  double _snr_db = 0;
  double _found_db[4] = {0, 0, 0, 0};
  int _better = 0;              // Auto: detections in a row that found another subcarrier clearly stronger
};

}  // namespace fpvmac
