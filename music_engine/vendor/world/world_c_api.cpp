#include "world_c_api.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <vector>

#include "world/cheaptrick.h"
#include "world/d4c.h"
#include "world/dio.h"
#include "world/stonemask.h"
#include "world/synthesis.h"

namespace {
constexpr double period = 5.0;

bool valid_rate(int fs) { return fs >= 16000 && fs <= 192000; }

// Validate the ranges before touching memory. As with any C API the
// caller must supply live allocations of at least the declared sizes.
bool buffers(const double *pcm, int n, const double *f0, int frames,
             const double *sp, const double *ap, size_t cells) {
  const double *ptr[] = {pcm, f0, sp, ap};
  const size_t lengths[] = {static_cast<size_t>(n), static_cast<size_t>(frames),
                            cells, cells};
  std::uintptr_t begin[4], end[4];
  for (int i = 0; i < 4; ++i) {
    begin[i] = reinterpret_cast<std::uintptr_t>(ptr[i]);
    end[i] = begin[i] + lengths[i] * sizeof(double);
    if (!ptr[i] || begin[i] % alignof(double) || end[i] <= begin[i]) return false;
    for (int j = 0; j < i; ++j)
      if (begin[i] < end[j] && begin[j] < end[i]) return false;
  }
  return true;
}

int dimensions(int fs, int n, int fft, int frames, size_t sp, size_t ap) {
  const int count = world_get_f0_length(fs, n, period);
  if (count < 0) return count;
  // Bounded to 2401 frames x 8193 bins, also safe on 32-bit targets.
  if (frames < 2 || frames != count || fft != world_get_fft_size(fs))
    return WORLD_INVALID;
  const size_t cells = static_cast<size_t>(frames) * (fft / 2 + 1);
  return sp == cells && ap == cells ? WORLD_OK : WORLD_INVALID;
}

template <class T>
std::vector<T *> rows(T *data, int frames, int fft) {
  std::vector<T *> result(frames);
  for (int i = 0; i < frames; ++i) result[i] = data + i * (fft / 2 + 1);
  return result;
}

template <class F> int run(F body) noexcept {
  try {
    world_scratch::Scope scope;
    return body();
  } catch (const std::bad_array_new_length &) {
    return WORLD_OVERFLOW;
  } catch (const std::length_error &) {
    return WORLD_OVERFLOW;
  } catch (const std::bad_alloc &) {
    return WORLD_OOM;
  } catch (...) {
    return WORLD_INTERNAL;
  }
}
}  // namespace

extern "C" int world_get_fft_size(int fs) noexcept {
  if (!valid_rate(fs)) return WORLD_INVALID;
  CheapTrickOption opt;
  InitializeCheapTrickOption(fs, &opt);
  return opt.fft_size;
}

extern "C" int world_get_f0_length(int fs, int n, double period_ms) noexcept {
  if (!valid_rate(fs) || n <= 0 || period_ms != period) return WORLD_INVALID;
  // One 10 s cache block plus up to a second of guard on either side.
  if (n > 12 * fs) return WORLD_OVERFLOW;
  return GetSamplesForDIO(fs, n, period_ms);
}

extern "C" int world_analyze(int fs, const double *x, int n, int fft,
                             double *f0, int frames, double *sp, size_t sp_len,
                             double *ap, size_t ap_len) noexcept {
  const int status = dimensions(fs, n, fft, frames, sp_len, ap_len);
  if (status) return status;
  if (!buffers(x, n, f0, frames, sp, ap, sp_len))
    return WORLD_INVALID;
  for (int i = 0; i < n; ++i)
    if (!std::isfinite(x[i]) || std::abs(x[i]) > 16.0) return WORLD_INVALID;

  return run([&] {
    std::vector<double> times(frames), raw(frames);
    auto power = rows(sp, frames, fft);
    auto noise = rows(ap, frames, fft);
    DioOption dio;
    InitializeDioOption(&dio);
    dio.frame_period = period;
    dio.f0_floor = 65;
    dio.f0_ceil = 1100;
    dio.speed = std::clamp(fs / 12000, 1, 12);
    Dio(x, n, fs, &dio, times.data(), raw.data());
    for (double &v : raw)
      if (!(v >= 65 && v <= 1100)) v = 0;
    StoneMask(x, n, fs, times.data(), raw.data(), frames, f0);
    for (int i = 0; i < frames; ++i)
      if (!(f0[i] >= 65 && f0[i] <= 1100)) f0[i] = 0;

    CheapTrickOption ct;
    InitializeCheapTrickOption(fs, &ct);
    CheapTrick(x, n, fs, times.data(), f0, frames, &ct, power.data());
    D4COption d4c;
    InitializeD4COption(&d4c);
    D4C(x, n, fs, times.data(), f0, frames, fft, &d4c, noise.data());
    for (size_t i = 0; i < sp_len; ++i) {
      // Keep the logarithms in Synthesis defined even for silence.
      sp[i] = std::isfinite(sp[i]) ? std::clamp(sp[i], 1e-30, 1e12) : 1e-30;
      ap[i] = std::isfinite(ap[i]) ? std::clamp(ap[i], 0.0, 1.0) : 1.0;
    }
    return WORLD_OK;
  });
}

extern "C" int world_synthesize(int fs, const double *f0, int frames, int fft,
                                const double *sp, size_t sp_len, const double *ap,
                                size_t ap_len, double *y, int n) noexcept {
  const int status = dimensions(fs, n, fft, frames, sp_len, ap_len);
  if (status) return status;
  if (!buffers(y, n, f0, frames, sp, ap, sp_len))
    return WORLD_INVALID;
  for (int i = 0; i < frames; ++i)
    if (f0[i] != 0 && !(f0[i] >= 65 && f0[i] <= 1100)) return WORLD_INVALID;
  for (size_t i = 0; i < sp_len; ++i)
    if (!(sp[i] > 0 && sp[i] <= 1e12 && ap[i] >= 0 && ap[i] <= 1))
      return WORLD_INVALID;

  return run([&] {
    auto power = rows(sp, frames, fft);
    auto noise = rows(ap, frames, fft);
    // WORLD resets a stack-local RandnState per call. Hold the final F0
    // for a partial hop instead of extrapolating a falling pitch past zero.
    std::vector<double> pitch(f0, f0 + frames);
    pitch.push_back(f0[frames - 1]);
    power.push_back(power.back());
    noise.push_back(noise.back());
    Synthesis(pitch.data(), frames + 1, power.data(), noise.data(), fft,
              period, fs, n, y);
    for (int i = 0; i < n; ++i)
      if (!std::isfinite(y[i])) return WORLD_INTERNAL;
    return WORLD_OK;
  });
}
