#define _GNU_SOURCE
#ifndef _XOPEN_SOURCE
#define _XOPEN_SOURCE 700
#endif
#include "locks.h"
#include "locks-internal.h"
#include "witness.h"

#include <errno.h>
#include <inttypes.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

struct thread_entry {
    uint64_t thread_bits;
    void *(*start)(void *);
    void *argument;
    const char *site;
    uint64_t token;
    uint64_t parent;
    uint64_t heap_sequence;
    _Atomic uint64_t tid;
    int retire_on_return;
    int finished;
    struct thread_entry *next;
};

static struct thread_entry *threads;
static uint64_t next_thread_token;
static _Thread_local uint64_t bound_next_token;
static _Thread_local const char *bound_next_site;

int witness_thread_bind_next_token(uint64_t token, const char *site) {
#if defined(WL_LINK_WRAP_PTHREAD)
    bound_next_token = token;
    bound_next_site = site;
    return 1;
#else
    (void)token;
    (void)site;
    return 0;
#endif
}

// Only this ABI defines pthread_t as an unsigned long handle
#if defined(__GLIBC__) && defined(__x86_64__) && !defined(__ILP32__)
#define WITNESS_GLIBC_THREAD_BITS 1
_Static_assert(_Generic((pthread_t)0, unsigned long: 1, default: 0), "glibc pthread_t representation");
_Static_assert(sizeof(pthread_t) == sizeof(uint64_t), "glibc pthread_t size");
#else
#define WITNESS_GLIBC_THREAD_BITS 0
#endif

static int thread_matches(const struct thread_entry *entry, pthread_t thread) {
#if WITNESS_GLIBC_THREAD_BITS
    return entry->thread_bits == (uint64_t)thread;
#else
    (void)entry;
    (void)thread;
    return 0;
#endif
}

static void record_thread_provider(const char *kind, const char *site, uint64_t token,
                                   uint64_t target, uint64_t parent, int status, int libc) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (!witness_thread_registered()) witness_record_dropped();
    if (!witness_locks_valid_site(site)) { witness_locks_fail(); errno = saved_errno; return; }
    uint64_t current_sequence = witness_locks_next_sequence();
    if (current_sequence == 0) { errno = saved_errno; return; }
    char line[512];
    uint64_t order = witness_observation_order();
    int length = snprintf(line, sizeof(line),
        "{\"kind\":\"%s\",\"site\":\"%s\",\"pid\":\"%" PRIuMAX "\",\"tid\":\"%" PRIu64
        "\",\"seq\":\"%" PRIu64 "\",\"threadToken\":\"%" PRIu64
        "\",\"targetTid\":\"%" PRIu64 "\",\"parentTid\":\"%" PRIu64
        "\",\"status\":\"%d\",\"observationOrder\":\"%" PRIu64 "\"%s}\n",
        kind, site, (uintmax_t)witness_process_id(), witness_thread_id(), current_sequence, token, target, parent, status, order,
        libc ? ",\"libcThreadProvider\":\"glibc\"" : "");
    witness_locks_write_record(line, length, sizeof(line));
    errno = saved_errno;
}

static void record_thread(const char *kind, const char *site, uint64_t token,
                          uint64_t target, uint64_t parent, int status) {
    record_thread_provider(kind, site, token, target, parent, status, 0);
}

static void thread_end(void *argument) {
    if (!witness_recording_allowed()) return;
    struct thread_entry *entry = argument;
    witness_heap_thread_set_origin(0, 0);
    record_thread("thread-function-return", entry->site, entry->token,
                  atomic_load_explicit(&entry->tid, memory_order_relaxed), entry->parent, 0);
    int saved_errno = errno;
    struct thread_entry *retired = NULL;
    if (!witness_locks_registry_lock()) { errno = saved_errno; return; }
    entry->finished = 1;
    if (entry->retire_on_return) {
        struct thread_entry **link = &threads;
        while (*link != NULL && *link != entry) link = &(*link)->next;
        if (*link != NULL) *link = entry->next;
        retired = entry;
    }
    witness_locks_registry_unlock();
    WL_REAL_FREE(retired);
    errno = saved_errno;
}

uint64_t witness_thread_token(void) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return 0;
    if (!witness_locks_registry_lock()) { errno = saved_errno; return 0; }
    uint64_t token = 0;
    if (next_thread_token == UINT64_MAX) witness_locks_fail();
    else token = ++next_thread_token;
    witness_locks_registry_unlock();
    errno = saved_errno;
    return token;
}

void witness_thread_observe(const char *site, uint64_t token, uint64_t parent, int started) {
    if (!witness_recording_allowed()) return;
    witness_register_thread(site);
    uint64_t tid = witness_thread_id();
    record_thread(started ? "thread-start" : "thread-function-return", site, token, tid, parent, 0);
}

void witness_join_observe(const char *site, uint64_t token, int started) {
    if (!witness_recording_allowed()) return;
    witness_register_thread(site);
    if (started) witness_locks_flush_held();
    record_thread(started ? "join-start" : "join-end", site, token, 0, 0, 0);
}

static void *thread_start(void *argument) {
    int saved_errno = errno;
    struct thread_entry *entry = argument;
    witness_register_thread(entry->site);
    uint64_t tid = witness_thread_id();
    // Thread IDs do not need the registry lock or its cross-thread ordering
    atomic_store_explicit(&entry->tid, tid, memory_order_relaxed);
    void *value;
    int target_errno;
    pthread_cleanup_push(thread_end, entry);
    record_thread("thread-start", entry->site, entry->token, tid, entry->parent, 0);
    witness_heap_thread_set_origin(entry->heap_sequence ? entry->parent : 0, entry->heap_sequence);
    errno = saved_errno;
    value = entry->start(entry->argument);
    target_errno = errno;
    pthread_cleanup_pop(1);
    errno = target_errno;
    return value;
}

static int thread_create(pthread_t *thread, const pthread_attr_t *attr,
                         void *(*start)(void *), void *argument, const char *site, int certified,
                         uint64_t heap_sequence) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_CREATE(thread, attr, start, argument);
    int saved_errno = errno;
    int libc = certified && witness_locks_qualified_thread_provider(0);
    witness_register_thread(site);
    int detached = 0;
    if (attr != NULL) {
        int detach_state = PTHREAD_CREATE_JOINABLE;
        if (pthread_attr_getdetachstate(attr, &detach_state) == 0 && detach_state == PTHREAD_CREATE_DETACHED) {
            detached = 1;
        }
    }
    struct thread_entry *entry = WL_REAL_CALLOC(1, sizeof(*entry));
    if (entry == NULL) {
        witness_locks_fail();
        errno = saved_errno;
        return WL_REAL_PTHREAD_CREATE(thread, attr, start, argument);
    }
    entry->start = start;
    entry->argument = argument;
    entry->site = site;
    entry->parent = witness_thread_id();
    entry->heap_sequence = libc ? heap_sequence : 0;
    entry->retire_on_return = detached;
    atomic_init(&entry->tid, 0);
    if (!witness_locks_registry_lock()) {
        WL_REAL_FREE(entry);
        errno = saved_errno;
        return WL_REAL_PTHREAD_CREATE(thread, attr, start, argument);
    }
    uint64_t token = 0;
    if (bound_next_token != 0) {
        token = bound_next_token;
        if (bound_next_site != NULL) {
            site = bound_next_site;
            entry->site = site;
        }
        bound_next_token = 0;
        bound_next_site = NULL;
    } else if (next_thread_token == UINT64_MAX) {
        witness_locks_fail();
        witness_locks_registry_unlock();
        WL_REAL_FREE(entry);
        errno = saved_errno;
        return WL_REAL_PTHREAD_CREATE(thread, attr, start, argument);
    } else {
        token = ++next_thread_token;
    }
    uint64_t parent = entry->parent;
    entry->token = token;
    // Register the handle before the new thread reports its native identity
    record_thread("thread-create-start", site, token, 0, parent, 0);
    errno = saved_errno;
    int result = WL_REAL_PTHREAD_CREATE(thread, attr, thread_start, entry);
    int target_errno = errno;
    record_thread_provider("thread-create-end", site, token, 0, parent, result, libc && result == 0);
#if WITNESS_GLIBC_THREAD_BITS
    struct thread_entry *retired = NULL;
    if (result == 0 && !detached) {
        entry->thread_bits = (uint64_t)*thread;
        struct thread_entry **link = &threads;
        while (*link != NULL) {
            struct thread_entry *old = *link;
            // Reuse makes a finished old entry unable to name the new thread
            if (old->finished && old->thread_bits == entry->thread_bits) {
                *link = old->next;
                old->next = retired;
                retired = old;
            } else link = &old->next;
        }
        entry->next = threads;
        threads = entry;
    }
#else
    // Without known handle bits, cleanup owns the entry and joins remain unqualified
    entry->retire_on_return = 1;
#endif
    witness_locks_registry_unlock();
#if WITNESS_GLIBC_THREAD_BITS
    while (retired != NULL) {
        struct thread_entry *next = retired->next;
        WL_REAL_FREE(retired);
        retired = next;
    }
#endif
    if (result != 0) WL_REAL_FREE(entry);
    errno = target_errno;
    return result;
}

int witness_thread_create(pthread_t *thread, const pthread_attr_t *attr,
                          void *(*start)(void *), void *argument, const char *site) {
    return thread_create(thread, attr, start, argument, site, 0, 0);
}

int __witnesslane_compiled_thread_create(pthread_t *thread, const pthread_attr_t *attr,
                                        void *(*start)(void *), void *argument, const char *site) {
    return thread_create(thread, attr, start, argument, site, 1, 0);
}

int __witnesslane_compiled_thread_create_heap(pthread_t *thread, const pthread_attr_t *attr,
                                             void *(*start)(void *), void *argument, const char *site,
                                             uint64_t heap_sequence) {
    return thread_create(thread, attr, start, argument, site, 1, heap_sequence);
}

static int thread_join(pthread_t thread, void **value, const char *site, int certified) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_JOIN(thread, value);
    int saved_errno = errno;
    int libc = certified && witness_locks_qualified_thread_provider(1);
    witness_register_thread(site);
    uint64_t token = 0;
    uint64_t target = 0;
    if (!witness_locks_registry_lock()) {
        errno = saved_errno;
        return WL_REAL_PTHREAD_JOIN(thread, value);
    }
    for (const struct thread_entry *entry = threads; entry != NULL; entry = entry->next) {
        if (thread_matches(entry, thread)) {
            token = entry->token;
            target = atomic_load_explicit(&entry->tid, memory_order_relaxed);
            break;
        }
    }
    witness_locks_registry_unlock();
    witness_locks_flush_held();
    record_thread("join-start", site, token, target, 0, 0);
    errno = saved_errno;
    int result = WL_REAL_PTHREAD_JOIN(thread, value);
    int target_errno = errno;
    struct thread_entry *retired = NULL;
    if (token != 0 && witness_locks_registry_lock()) {
        struct thread_entry **link = &threads;
        while (*link != NULL && (*link)->token != token) link = &(*link)->next;
        if (*link != NULL) {
            struct thread_entry *entry = *link;
            // Refresh target tid after join so immediate joins still record the child tid
            target = atomic_load_explicit(&entry->tid, memory_order_relaxed);
            if (result == 0) {
                *link = entry->next;
                // A replacement join may return before the worker reaches cleanup
                if (entry->finished) retired = entry;
                else entry->retire_on_return = 1;
            }
        }
        witness_locks_registry_unlock();
    }
    record_thread_provider("join-end", site, token, target, 0, result, libc && result == 0);
    if (retired != NULL) WL_REAL_FREE(retired);
    errno = target_errno;
    return result;
}

int witness_thread_join(pthread_t thread, void **value, const char *site) {
    return thread_join(thread, value, site, 0);
}

int __witnesslane_compiled_thread_join(pthread_t thread, void **value, const char *site) {
    return thread_join(thread, value, site, 1);
}

int witness_thread_detach(pthread_t thread, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_DETACH(thread);
    int saved_errno = errno;
    witness_register_thread(site);
    struct thread_entry *retired = NULL;
    if (!witness_locks_registry_lock()) {
        errno = saved_errno;
        return WL_REAL_PTHREAD_DETACH(thread);
    }
    struct thread_entry **link = &threads;
    while (*link != NULL && !thread_matches(*link, thread)) link = &(*link)->next;
    errno = saved_errno;
    int result = WL_REAL_PTHREAD_DETACH(thread);
    int target_errno = errno;
    if (result == 0 && *link != NULL) {
        struct thread_entry *entry = *link;
        entry->retire_on_return = 1;
        if (entry->finished) {
            *link = entry->next;
            retired = entry;
        }
    }
    witness_locks_registry_unlock();
    WL_REAL_FREE(retired);
    errno = target_errno;
    return result;
}

#if defined(WL_LINK_WRAP_PTHREAD) || defined(__CPPCHECK__)
static _Thread_local int wl_thread_wrap_depth;

int __wrap_pthread_create(pthread_t *thread, const pthread_attr_t *attr,
                          void *(*start)(void *), void *argument) {
    if (wl_thread_wrap_depth || !witness_recording_allowed()) {
        return WL_REAL_PTHREAD_CREATE(thread, attr, start, argument);
    }
    wl_thread_wrap_depth++;
    int res = thread_create(thread, attr, start, argument, "wl-wrap-thread-create", 1, 0);
    wl_thread_wrap_depth--;
    return res;
}

int __wrap_pthread_join(pthread_t thread, void **value) {
    if (wl_thread_wrap_depth || !witness_recording_allowed()) {
        return WL_REAL_PTHREAD_JOIN(thread, value);
    }
    wl_thread_wrap_depth++;
    int res = thread_join(thread, value, "wl-wrap-thread-join", 1);
    wl_thread_wrap_depth--;
    return res;
}

int __wrap_pthread_detach(pthread_t thread) {
    if (wl_thread_wrap_depth || !witness_recording_allowed()) {
        return WL_REAL_PTHREAD_DETACH(thread);
    }
    wl_thread_wrap_depth++;
    int res = witness_thread_detach(thread, "wl-wrap-thread-detach");
    wl_thread_wrap_depth--;
    return res;
}
#endif
