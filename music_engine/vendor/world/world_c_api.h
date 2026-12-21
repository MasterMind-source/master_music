#ifndef MUSIC_ENGINE_WORLD_C_API_H
#define MUSIC_ENGINE_WORLD_C_API_H

#include <stddef.h>

#ifdef __cplusplus
#define WORLD_NOEXCEPT noexcept
extern "C" {
#else
#define WORLD_NOEXCEPT
#endif

enum {
  WORLD_OK = 0,
  WORLD_INVALID = -1,
  WORLD_OOM = -2,
  WORLD_OVERFLOW = -3,
  WORLD_INTERNAL = -4
};

// Queries return a positive count or a negative status. PCM and F0 counts
// are in samples and frames respectively. Matrices are contiguous row-major
// doubles. Callers own distinct, aligned buffers of the stated lengths.
int world_get_fft_size(int fs) WORLD_NOEXCEPT;
int world_get_f0_length(int fs, int n, double period_ms) WORLD_NOEXCEPT;
int world_analyze(int fs, const double *x, int n, int fft_size, double *f0,
                  int frames, double *sp, size_t sp_len, double *ap,
                  size_t ap_len) WORLD_NOEXCEPT;
int world_synthesize(int fs, const double *f0, int frames, int fft_size,
                     const double *sp, size_t sp_len, const double *ap,
                     size_t ap_len, double *y, int n) WORLD_NOEXCEPT;

#ifdef __cplusplus
}

#include <memory>
#include <new>
#include <unordered_map>

// The ABI never calls back into the host. Each rendering thread owns its
// scratch set until the corresponding analysis/synthesis returns or throws.
namespace world_scratch {
using Array = std::unique_ptr<void, void (*)(void *)>;
using Arrays = std::unordered_map<void *, Array>;
inline thread_local Arrays *active = nullptr;
struct Scope {
  Arrays arrays;
  Arrays *previous = active;
  Scope() { active = &arrays; }
  ~Scope() { active = previous; }
};
template <class T> T *track(T *ptr) {
  if (!ptr) throw std::bad_alloc();
  Array owner(ptr, [](void *p) { delete[] static_cast<T *>(p); });
  active->emplace(ptr, std::move(owner));
  return ptr;
}
inline void release(void *ptr) { active->erase(ptr); }
}  // namespace world_scratch
#endif
#undef WORLD_NOEXCEPT
#endif
