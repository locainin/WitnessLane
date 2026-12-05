#ifndef WITNESS_GENERIC_H
#define WITNESS_GENERIC_H

#include "witness.h"
#include <stdatomic.h>
#include <stdint.h>

_Static_assert(sizeof(_Atomic uint32_t) == sizeof(uint32_t),
               "Observed atomic width is unsupported");

typedef struct { const char *site; int main_thread; } witness_generic_guard;

static inline witness_generic_guard witness_generic_scope(const char *site) {
    witness_event(WITNESS_SCOPE_ENTER, site, 0, 0);
    return (witness_generic_guard){site, 0};
}

static inline void witness_generic_scope_end(witness_generic_guard *guard) {
    witness_event(WITNESS_SCOPE_EXIT, guard->site, 0, 0);
}

static inline witness_generic_guard witness_generic_thread(const char *site, int main_thread) {
    witness_event(WITNESS_THREAD_START, site, 0, 0);
    return (witness_generic_guard){site, main_thread};
}

static inline void witness_generic_thread_end(witness_generic_guard *guard) {
    if (guard->main_thread) witness_event(WITNESS_STATUS, guard->site, 0, 0);
    witness_event(WITNESS_THREAD_END, guard->site, 0, 0);
}

#define WITNESS_GENERIC_SCOPE(site, name) \
    witness_generic_guard name __attribute__((cleanup(witness_generic_scope_end))) = witness_generic_scope(site)
#define WITNESS_GENERIC_THREAD(site, main_thread, name) \
    witness_generic_guard name __attribute__((cleanup(witness_generic_thread_end))) = witness_generic_thread(site, main_thread)

static inline uint32_t witness_generic_read_u32(uint32_t value, const char *site) {
    witness_event(WITNESS_READ, site, value, 0);
    return value;
}

static inline uint32_t witness_generic_read_u32_at(uint32_t value, const void *address, const char *site) {
    witness_event(WITNESS_READ, site, value, (uint64_t)(uintptr_t)address);
    return value;
}

static inline void witness_generic_pointer_u32(const uint32_t *address, const char *site) {
    witness_event(WITNESS_POINTER_VALUE, site, (uint64_t)(uintptr_t)address, 0);
}

static inline void witness_generic_store_u32(_Atomic uint32_t *address, uint32_t value, const char *site) {
    atomic_store(address, value);
    witness_event(WITNESS_WRITE, site, value, (uint64_t)(uintptr_t)address);
}

static inline uint32_t witness_generic_assign_u32(uint32_t *address, uint32_t value, const char *site) {
    *address = value;
    witness_event(WITNESS_WRITE, site, value, (uint64_t)(uintptr_t)address);
    return value;
}

// The supplied value comes from the original access, so logging performs no extra read
#define WITNESS_GENERIC_UNSIGNED(bits) \
static inline uint##bits##_t witness_generic_read_u##bits##_at( \
        uint##bits##_t value, const uint##bits##_t *address, const char *site) { \
    witness_event(WITNESS_READ, site, value, (uint64_t)(uintptr_t)address); \
    return value; \
} \
static inline void witness_generic_pointer_u##bits(const uint##bits##_t *address, const char *site) { \
    witness_event(WITNESS_POINTER_VALUE, site, (uint64_t)(uintptr_t)address, 0); \
} \
static inline uint##bits##_t witness_generic_assign_u##bits( \
        uint##bits##_t *address, uint##bits##_t value, const char *site) { \
    *address = value; \
    witness_event(WITNESS_WRITE, site, value, (uint64_t)(uintptr_t)address); \
    return value; \
}
WITNESS_GENERIC_UNSIGNED(8)
WITNESS_GENERIC_UNSIGNED(16)
WITNESS_GENERIC_UNSIGNED(64)
#undef WITNESS_GENERIC_UNSIGNED

static inline int witness_generic_check(int value, const char *site) {
    witness_event(WITNESS_CHECK, site, value != 0, 1);
    return value;
}

static inline void witness_generic_check_int32(int observed, int expected, const char *site) {
    _Static_assert(sizeof(int) == sizeof(int32_t), "Expected 32-bit int for check operands");
    witness_event(WITNESS_CHECK, site, (uint32_t)observed, (uint32_t)expected);
}

#endif
