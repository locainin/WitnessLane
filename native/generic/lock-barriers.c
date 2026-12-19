#define _GNU_SOURCE
#define _XOPEN_SOURCE 700
#include "locks.h"
#include "locks-internal.h"
#include "witness.h"

#include <errno.h>
#include <stdatomic.h>

// Barrier slots are never recycled, so an address cannot reuse a lifetime ID
#define WITNESS_BARRIER_LIFETIMES 4096U
struct barrier_entry {
    const pthread_barrier_t *address;
    _Atomic unsigned active;
};
static struct barrier_entry barriers[WITNESS_BARRIER_LIFETIMES];
static _Atomic unsigned barrier_count;
static _Atomic uint64_t barrier_ordinal;
static uint64_t next_barrier_ordinal(void) {
    uint64_t value = atomic_load_explicit(&barrier_ordinal, memory_order_relaxed);
    for (;;) {
        if (value == UINT64_MAX) {
            witness_record_dropped();
            return 0;
        }
        if (atomic_compare_exchange_weak_explicit(&barrier_ordinal, &value, value + 1,
                                                  memory_order_relaxed, memory_order_relaxed)) return value + 1;
    }
}

// Rust provides a live borrow for the wait, not an observable init/destroy lifetime
void __wl_rust_barrier_arrive(const char *site, const void *address, uint64_t count) {
    if (!witness_probe_enter()) return;
    unsigned participants = count > UINT32_MAX ? UINT32_MAX : (unsigned)count;
    witness_barrier_marked(WITNESS_BARRIER_ARRIVE, site, address, participants, 0, 0, next_barrier_ordinal());
    witness_probe_leave();
}

void __wl_rust_barrier_leave(const char *site, const void *address, int status) {
    if (!witness_probe_enter()) return;
    witness_barrier_marked(WITNESS_BARRIER_LEAVE, site, address, 0, status, 0, next_barrier_ordinal());
    witness_probe_leave();
}

static unsigned barrier_lookup(const pthread_barrier_t *barrier) {
    unsigned count = atomic_load_explicit(&barrier_count, memory_order_relaxed);
    for (unsigned index = count; index > 0; index--) {
        struct barrier_entry *entry = &barriers[index - 1];
        if (atomic_load_explicit(&entry->active, memory_order_acquire) && entry->address == barrier) return index;
    }
    return 0;
}

static unsigned barrier_register(const pthread_barrier_t *barrier) {
    if (barrier_lookup(barrier)) {
        witness_record_dropped();
        return 0;
    }
    unsigned count = atomic_load_explicit(&barrier_count, memory_order_relaxed);
    for (;;) {
        if (count == WITNESS_BARRIER_LIFETIMES) {
            witness_record_dropped();
            return 0;
        }
        if (atomic_compare_exchange_weak_explicit(&barrier_count, &count, count + 1,
                                                  memory_order_relaxed, memory_order_relaxed)) break;
    }
    barriers[count].address = barrier;
    atomic_store_explicit(&barriers[count].active, 1, memory_order_release);
    return count + 1;
}

static void barrier_event(enum witness_kind kind, const char *site, const pthread_barrier_t *barrier,
                          unsigned participants, int status, unsigned lifetime) {
    uint64_t ordinal = lifetime ? next_barrier_ordinal() : 0;
    if (ordinal) witness_barrier_marked(kind, site, barrier, participants, status, lifetime, ordinal);
    else witness_barrier(kind, site, barrier, participants, status);
}

int witness_barrier_init(pthread_barrier_t *barrier, const pthread_barrierattr_t *attr,
                         unsigned count, const char *site) {
    if (!witness_recording_allowed()) return pthread_barrier_init(barrier, attr, count);
    int result = pthread_barrier_init(barrier, attr, count);
    int saved_errno = errno;
    unsigned lifetime = 0;
#if defined(__GLIBC__) && defined(__x86_64__)
    int shared = PTHREAD_PROCESS_PRIVATE;
    if (result == 0 && witness_locks_qualified_barrier_profile() && (attr == NULL ||
        (pthread_barrierattr_getpshared(attr, &shared) == 0 && shared == PTHREAD_PROCESS_PRIVATE))) {
        lifetime = barrier_register(barrier);
    }
#endif
    barrier_event(WITNESS_BARRIER_INIT, site, barrier, count, result, lifetime);
    errno = saved_errno;
    return result;
}

int witness_barrier_wait(pthread_barrier_t *barrier, const char *site) {
    if (!witness_recording_allowed()) return pthread_barrier_wait(barrier);
    int saved_errno = errno;
    unsigned lifetime = barrier_lookup(barrier);
    barrier_event(WITNESS_BARRIER_ARRIVE, site, barrier, 0, 0, lifetime);
    errno = saved_errno;
    int result = pthread_barrier_wait(barrier);
    saved_errno = errno;
    barrier_event(WITNESS_BARRIER_LEAVE, site, barrier, 0, result, lifetime);
    errno = saved_errno;
    return result;
}

int witness_barrier_destroy(pthread_barrier_t *barrier, const char *site) {
    if (!witness_recording_allowed()) return pthread_barrier_destroy(barrier);
    int saved_errno = errno;
    unsigned lifetime = barrier_lookup(barrier);
    errno = saved_errno;
    int result = pthread_barrier_destroy(barrier);
    saved_errno = errno;
    barrier_event(WITNESS_BARRIER_DESTROY, site, barrier, 0, result, lifetime);
    if (result == 0 && lifetime) atomic_store_explicit(&barriers[lifetime - 1].active, 0, memory_order_relaxed);
    errno = saved_errno;
    return result;
}

int __witnesslane_compiled_pthread_barrier_init(pthread_barrier_t *barrier, const pthread_barrierattr_t *attr,
                                                 unsigned count, const char *site) {
    return witness_barrier_init(barrier, attr, count, site);
}

int __witnesslane_compiled_pthread_barrier_wait(pthread_barrier_t *barrier, const char *site) {
    return witness_barrier_wait(barrier, site);
}

int __witnesslane_compiled_pthread_barrier_destroy(pthread_barrier_t *barrier, const char *site) {
    return witness_barrier_destroy(barrier, site);
}

