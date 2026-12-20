#define _GNU_SOURCE
#include "witness.h"
#include "witness-events-internal.h"
#include "transport.h"

#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#if defined(__GLIBC__) && defined(__x86_64__)
#include <link.h>
#include "libc-build-id.h"
#endif

#ifdef WL_LINK_WRAP_PTHREAD
extern int __real_pthread_create(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
extern int __real_pthread_join(pthread_t, void **);
extern int __real_pthread_mutex_init(pthread_mutex_t *, const pthread_mutexattr_t *);
extern int __real_pthread_mutex_lock(pthread_mutex_t *);
extern int __real_pthread_mutex_trylock(pthread_mutex_t *);
extern int __real_pthread_mutex_unlock(pthread_mutex_t *);
extern int __real_pthread_mutex_destroy(pthread_mutex_t *);
#define WL_REAL_PTHREAD_CREATE __real_pthread_create
#define WL_REAL_PTHREAD_JOIN __real_pthread_join
#define WL_REAL_PTHREAD_MUTEX_INIT __real_pthread_mutex_init
#define WL_REAL_PTHREAD_MUTEX_LOCK __real_pthread_mutex_lock
#define WL_REAL_PTHREAD_MUTEX_TRYLOCK __real_pthread_mutex_trylock
#define WL_REAL_PTHREAD_MUTEX_UNLOCK __real_pthread_mutex_unlock
#define WL_REAL_PTHREAD_MUTEX_DESTROY __real_pthread_mutex_destroy
#else
#define WL_REAL_PTHREAD_CREATE pthread_create
#define WL_REAL_PTHREAD_JOIN pthread_join
#define WL_REAL_PTHREAD_MUTEX_INIT pthread_mutex_init
#define WL_REAL_PTHREAD_MUTEX_LOCK pthread_mutex_lock
#define WL_REAL_PTHREAD_MUTEX_TRYLOCK pthread_mutex_trylock
#define WL_REAL_PTHREAD_MUTEX_UNLOCK pthread_mutex_unlock
#define WL_REAL_PTHREAD_MUTEX_DESTROY pthread_mutex_destroy
#endif

#ifdef WL_LINK_WRAP_MALLOC
extern void *__real_malloc(size_t);
extern void *__real_calloc(size_t, size_t);
extern void __real_free(void *);
#define WL_REAL_MALLOC __real_malloc
#define WL_REAL_CALLOC __real_calloc
#define WL_REAL_FREE __real_free
#else
#define WL_REAL_MALLOC malloc
#define WL_REAL_CALLOC calloc
#define WL_REAL_FREE free
#endif

// Each thread owns its sequence and stack; target accesses never hold a recorder lock
#define WITNESS_THREAD_LIMIT 4096
_Thread_local uint64_t witness_events_sequence;
static _Thread_local uint64_t observation_order;
static _Thread_local uint64_t thread_depth;
static _Thread_local int thread_depth_saturated;
static _Thread_local int thread_registered;
static _Thread_local int thread_finished;
static _Thread_local int probe_busy;
static _Thread_local int recorder_busy;
static _Thread_local int late_loss_reported;
static _Thread_local char thread_site[64];
static _Thread_local uint64_t reported_drops;
static _Thread_local int status_reported;
static _Thread_local int implicit_registration;
_Thread_local int witness_events_libc_thread_profile;
_Thread_local int witness_events_c_thread_custody_profile;
#if defined(__GLIBC__) && defined(__x86_64__)
_Thread_local char witness_events_libc_provider_build_id[WITNESS_BUILD_ID_BYTES * 2U + 1U];
#endif
static _Thread_local uint64_t heap_origin_thread;
static _Thread_local uint64_t heap_origin_sequence;
_Atomic uint64_t witness_events_dropped;
static _Atomic uint64_t seen_threads[WITNESS_THREAD_LIMIT];
static pthread_once_t cleanup_once = PTHREAD_ONCE_INIT;
static pthread_key_t cleanup_key;
static _Atomic int cleanup_ready;
static _Atomic int exit_ready;
// The high bit prevents new key users once process cleanup starts
#define CLEANUP_STOPPED (UINT_MAX / 2U + 1U)
static _Atomic unsigned cleanup_users;
static void report_late_probe(void);

uint64_t witness_heap_thread_origin(uint64_t *allocation_thread) {
    if (!witness_recording_allowed()) { *allocation_thread = 0; return 0; }
    *allocation_thread = heap_origin_thread;
    return heap_origin_sequence;
}

void witness_heap_thread_set_origin(uint64_t allocation_thread, uint64_t allocation_sequence) {
    if (!witness_recording_allowed()) return;
    heap_origin_thread = allocation_thread;
    heap_origin_sequence = allocation_sequence;
}

#if defined(__GLIBC__)
// Rust may place recorder objects after libc_nonshared in the link command
extern int __cxa_atexit(void (*callback)(void *), void *argument, void *handle);
extern void *__dso_handle __attribute__((visibility("hidden")));
#endif

uint64_t witness_process_id(void) {
    return witness_transport_process_id();
}

int witness_recording_allowed(void) {
    if (witness_transport_is_owner()) return 1;
    __wl_mark_process_boundary();
    return 0;
}

#if defined(__GLIBC__) && defined(__x86_64__)
#define MAIN_EXEC_MAX_RANGES 16U
struct exec_code_range {
    uintptr_t start;
    uintptr_t end;
};
static struct exec_code_range main_exec_ranges[MAIN_EXEC_MAX_RANGES];
static size_t main_exec_range_count;
static _Atomic unsigned main_exec_state;

static int collect_main_exec_ranges(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    (void)data;
    if (info->dlpi_name != NULL && info->dlpi_name[0] != '\0') return 0;
    for (ElfW(Half) i = 0; i < info->dlpi_phnum; ++i) {
        const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
        if (ph->p_type != PT_LOAD || (ph->p_flags & PF_X) == 0 || ph->p_memsz == 0) continue;
        if (main_exec_range_count >= MAIN_EXEC_MAX_RANGES) return 1;
        uintptr_t start = (uintptr_t)info->dlpi_addr + (uintptr_t)ph->p_vaddr;
        uintptr_t end = start + (uintptr_t)ph->p_memsz;
        main_exec_ranges[main_exec_range_count].start = start;
        main_exec_ranges[main_exec_range_count].end = end;
        main_exec_range_count++;
    }
    return 1;
}

static void init_main_exec_ranges(void) {
    unsigned expected = 0U;
    if (atomic_compare_exchange_strong_explicit(&main_exec_state, &expected, 1U,
            memory_order_acq_rel, memory_order_acquire)) {
        int saved_errno = errno;
        (void)dl_iterate_phdr(collect_main_exec_ranges, NULL);
        errno = saved_errno;
        atomic_store_explicit(&main_exec_state, 2U, memory_order_release);
    } else {
        while (atomic_load_explicit(&main_exec_state, memory_order_acquire) == 1U) {
            // Brief spin while another thread finishes the one-time phdr walk
        }
    }
}

static int is_process_boundary_symbol(const char *name) {
    static const char *const boundary_names[] = {
        "fork", "_Fork", "__fork", "__libc_fork", "forkpty",
        "vfork", "__vfork", "__libc_vfork",
        "clone", "__clone", "clone3", "daemon",
        "execl", "execle", "execlp", "execv", "execve", "execvp", "execvpe", "execveat", "fexecve",
        "posix_spawn", "posix_spawnp", "pidfd_spawn", "pidfd_spawnp",
        "system", "__libc_system", "popen", "popen64", "_IO_popen", "wordexp",
        "syscall", "__syscall", "dlopen", "dlmopen",
    };
    for (size_t i = 0; i < sizeof(boundary_names) / sizeof(boundary_names[0]); ++i) {
        if (strcmp(name, boundary_names[i]) == 0) return 1;
    }
    return 0;
}

void __wl_check_indirect_boundary(const void *target) {
    if (target == NULL) return;
    if (atomic_load_explicit(&main_exec_state, memory_order_acquire) != 2U) init_main_exec_ranges();
    uintptr_t addr = (uintptr_t)target;
    for (size_t i = 0; i < main_exec_range_count; ++i) {
        if (addr >= main_exec_ranges[i].start && addr < main_exec_ranges[i].end) return;
    }
    int saved_errno = errno;
    Dl_info info;
    if (!dladdr(target, &info) || info.dli_sname == NULL || is_process_boundary_symbol(info.dli_sname)) {
        __wl_mark_process_boundary();
    }
    errno = saved_errno;
}
#else
void __wl_check_indirect_boundary(const void *target) {
    (void)target;
    __wl_mark_process_boundary();
}
#endif

const void *witness_glibc_provider(void) {
#if defined(__GLIBC__) && defined(__x86_64__)
    int saved_errno = errno;
    // The already-loaded libc is the reference for resolved functions
    void *handle = dlopen("libc.so.6", RTLD_NOLOAD | RTLD_LAZY);
    if (handle == NULL) { errno = saved_errno; return NULL; }
    struct link_map *image = NULL;
    const void *base = dlinfo(handle, RTLD_DI_LINKMAP, &image) == 0 && image != NULL
        ? (const void *)(uintptr_t)image->l_addr : NULL;
    (void)dlclose(handle);
    errno = saved_errno;
    return base;
#else
    return NULL;
#endif
}

const void *witness_function_provider(const void *representation, size_t size) {
#if defined(__GLIBC__) && defined(__x86_64__)
    const void *address;
    Dl_info info;
    if (size != sizeof(address)) return NULL;
    // Read the function pointer without calling an interposable copy function
    const unsigned char *source = representation;
    unsigned char *target = (unsigned char *)&address;
    for (size_t index = 0; index < size; ++index) target[index] = source[index];
    int saved_errno = errno;
    const void *base = dladdr(address, &info) ? info.dli_fbase : NULL;
    errno = saved_errno;
    return base;
#else
    (void)representation;
    (void)size;
    return NULL;
#endif
}

static int qualified_libc_threads(void) {
#if defined(__GLIBC__) && defined(__x86_64__)
    // Compare linked function addresses without calling the target functions
#define PROVIDER(symbol) witness_function_provider(&(__typeof__(symbol) *){symbol}, sizeof(&(symbol)))
    const void *libc = witness_glibc_provider();
    int qualified = libc && PROVIDER(dlopen) == libc && PROVIDER(dlinfo) == libc && PROVIDER(dlclose) == libc &&
        PROVIDER(dladdr) == libc && PROVIDER(getenv) == libc && PROVIDER(puts) == libc && PROVIDER(abort) == libc &&
        PROVIDER(WL_REAL_PTHREAD_CREATE) == libc && PROVIDER(WL_REAL_PTHREAD_JOIN) == libc &&
        PROVIDER(WL_REAL_PTHREAD_MUTEX_LOCK) == libc && PROVIDER(WL_REAL_PTHREAD_MUTEX_UNLOCK) == libc && PROVIDER(syscall) == libc;
#undef PROVIDER
    return qualified;
#else
    return 0;
#endif
}

#if defined(__GLIBC__) && defined(__x86_64__)
static int witness_same_text(const char *left, const char *right, size_t limit) {
    if (!left || !right) return 0;
    for (size_t index = 0; index < limit; ++index) {
        if (left[index] != right[index]) return 0;
        if (left[index] == '\0') return 1;
    }
    return 0;
}

static int loader_injection_observed(void) {
    if (witness_transport_loader_injected()) return 1;
    const char *preload = getenv("LD_PRELOAD");
    const char *audit = getenv("LD_AUDIT");
    return (preload && *preload) || (audit && *audit);
}
#endif

int witness_glibc_function_matches(const void *function, const char *symbol, const char *expected_build_id) {
    int saved_errno = errno;
    int result = 0;
#if defined(__GLIBC__) && defined(__x86_64__)
    if (function && symbol && expected_build_id && qualified_libc_threads()) {
        const void *libc = witness_glibc_provider();
        Dl_info owner;
        char build_id[WITNESS_BUILD_ID_BYTES * 2U + 1U] = {0};
        // Both the call target and the note reader must belong to this loaded image
        if (!loader_injection_observed() && libc &&
            dladdr(function, &owner) && owner.dli_fbase == libc && owner.dli_saddr == function &&
            witness_same_text(owner.dli_sname, symbol, 256) && witness_libc_build_id(libc, build_id) &&
            witness_same_text(build_id, expected_build_id, sizeof(build_id))) result = 1;
    }
#else
    (void)function;
    (void)symbol;
    (void)expected_build_id;
#endif
    errno = saved_errno;
    return result;
}

static void qualify_libc_build_id(void) {
#if defined(__GLIBC__) && defined(__x86_64__)
    witness_events_libc_provider_build_id[0] = '\0';
    if (!witness_events_libc_thread_profile || observation_order != 0) return;
    // Loader injection cannot establish a closed provider identity
    if (loader_injection_observed()) return;
    (void)witness_libc_build_id(witness_glibc_provider(), witness_events_libc_provider_build_id);
#endif
}

void witness_qualify_thread_libc(void) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (witness_events_sequence == 0 && witness_process_id() == witness_thread_id()) {
        witness_events_libc_thread_profile = qualified_libc_threads();
        qualify_libc_build_id();
    }
    errno = saved_errno;
}

static int qualified_c_thread_custody_libc(void) {
#if defined(__GLIBC__) && defined(__x86_64__)
    // Known loader injection prevents a receipt even if no checked symbol changed
    if (loader_injection_observed()) return 0;
    // The custody receipt also covers every supported synchronization wrapper
#define PROVIDER(symbol) witness_function_provider(&(__typeof__(symbol) *){symbol}, sizeof(&(symbol)))
    const void *libc = witness_glibc_provider();
    int qualified = libc && PROVIDER(pthread_barrier_init) == libc && PROVIDER(pthread_barrier_wait) == libc &&
        PROVIDER(pthread_barrier_destroy) == libc && PROVIDER(pthread_barrierattr_getpshared) == libc &&
        PROVIDER(WL_REAL_PTHREAD_MUTEX_INIT) == libc && PROVIDER(WL_REAL_PTHREAD_MUTEX_DESTROY) == libc &&
        PROVIDER(pthread_mutexattr_init) == libc && PROVIDER(pthread_mutexattr_settype) == libc &&
        PROVIDER(pthread_mutexattr_destroy) == libc &&
        PROVIDER(WL_REAL_PTHREAD_MUTEX_TRYLOCK) == libc && PROVIDER(pthread_mutexattr_gettype) == libc &&
        PROVIDER(pthread_mutexattr_getpshared) == libc && PROVIDER(pthread_mutexattr_getrobust) == libc &&
        PROVIDER(pthread_mutexattr_getprotocol) == libc && PROVIDER(WL_REAL_MALLOC) == libc && PROVIDER(WL_REAL_CALLOC) == libc &&
        PROVIDER(WL_REAL_FREE) == libc && PROVIDER(getpid) == libc && PROVIDER(snprintf) == libc && PROVIDER(write) == libc;
#undef PROVIDER
    return qualified;
#else
    return 0;
#endif
}

// A peer object can supply a function with a pthread name. Only trust the
// linked libc implementations, without taking an application lock to cache them
void __wl_pthread_sync(const char *site, const void *address) {
#if defined(__GLIBC__) && defined(__x86_64__)
    int saved_errno = errno;
    if (!witness_probe_enter()) return;
    static _Thread_local int qualified;
    if (!qualified) {
#define PROVIDER(symbol) witness_function_provider(&(__typeof__(symbol) *){symbol}, sizeof(&(symbol)))
        const void *libc = witness_glibc_provider();
        qualified = libc && !loader_injection_observed() && PROVIDER(pthread_once) == libc &&
            PROVIDER(pthread_rwlock_rdlock) == libc && PROVIDER(pthread_rwlock_wrlock) == libc &&
            PROVIDER(pthread_rwlock_unlock) == libc ? 1 : -1;
#undef PROVIDER
    }
    if (qualified > 0) witness_event(WITNESS_POINTER_VALUE, site, (uintptr_t)address, 0);
    witness_probe_leave();
    errno = saved_errno;
#else
    (void)site;
    (void)address;
#endif
}

void witness_qualify_c_thread_libc(void) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (witness_events_sequence == 0 && witness_process_id() == witness_thread_id()) {
        witness_events_libc_thread_profile = qualified_libc_threads();
        witness_events_c_thread_custody_profile = observation_order == 0 && witness_events_libc_thread_profile && qualified_c_thread_custody_libc();
        qualify_libc_build_id();
    }
    errno = saved_errno;
}

uint64_t witness_events_next_observation_order(void) {
    if (observation_order == UINT64_MAX) return 0;
    return ++observation_order;
}

uint64_t witness_observation_order(void) {
    if (!witness_recording_allowed()) return 0;
    return witness_events_next_observation_order();
}

int witness_probe_enter(void) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return 0;
    if (probe_busy || recorder_busy || thread_finished) {
        witness_record_dropped();
        if (thread_finished) report_late_probe();
        errno = saved_errno;
        return 0;
    }
    probe_busy = 1;
    return 1;
}

void witness_probe_leave(void) {
    probe_busy = 0;
}

void witness_record_dropped(void) {
    if (!witness_recording_allowed()) return;
    atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
}

uint64_t witness_thread_id(void) {
    return witness_transport_thread_id();
}

int witness_events_valid_site(const char *site) {
    unsigned length = 0;
    if (site == NULL) return 0;
    while (site[length] != '\0') {
        unsigned char ch = (unsigned char)site[length];
        if (++length > 63 || !((ch >= 'a' && ch <= 'z') ||
                               (ch >= '0' && ch <= '9') || ch == '-')) return 0;
    }
    return length != 0;
}

// A callback after cleanup cannot be joined to the closed thread lifetime
static void report_late_probe(void) {
    if (!witness_recording_allowed()) return;
    if (late_loss_reported || recorder_busy || !thread_registered) return;
    late_loss_reported = 1;
    recorder_busy = 1;
    (void)witness_events_record_inner(WITNESS_STATUS, thread_site, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL);
    recorder_busy = 0;
}

// Closing a thread at guard exit would miss later callbacks on the same thread
static void finish_thread(void *unused) {
    (void)unused;
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (!thread_registered || thread_finished) return;
    if (recorder_busy || probe_busy) {
        witness_record_dropped();
        errno = saved_errno;
        return;
    }
    recorder_busy = 1;
    if (thread_depth || thread_depth_saturated) witness_record_dropped();
    uint64_t losses = atomic_load_explicit(&witness_events_dropped, memory_order_relaxed);
    uint64_t status_ok = 1;
    // A worker can be the last recorder after the main thread calls pthread_exit
    if ((!status_reported && (losses > 0 ||
                              (implicit_registration && witness_process_id() == witness_thread_id()))) ||
        (status_reported && losses != reported_drops)) {
        status_ok = witness_events_record_inner(WITNESS_STATUS, thread_site, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL);
    }
    uint64_t end_ok = witness_events_record_inner(WITNESS_THREAD_END, thread_site, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL);
    thread_finished = 1;
    recorder_busy = 0;
    // A loss during this thread's final writes must invalidate the otherwise closed lifetime
    if (!status_ok || !end_ok) report_late_probe();
    errno = saved_errno;
}

static void finish_process_thread(void *unused) {
    (void)unused;
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    finish_thread(NULL);
    // Do not delete a key while a thread is still installing its value
    unsigned users = atomic_fetch_or_explicit(&cleanup_users, CLEANUP_STOPPED, memory_order_acq_rel);
    if (atomic_exchange_explicit(&cleanup_ready, 0, memory_order_acq_rel)) {
        if (users != 0 || pthread_key_delete(cleanup_key) != 0) {
            witness_record_dropped();
            report_late_probe();
        }
    }
    errno = saved_errno;
}

#if !defined(__GLIBC__)
static void finish_process_thread_portable(void) { finish_process_thread(NULL); }
#endif

static void initialize_cleanup(void) {
    atomic_store_explicit(&cleanup_ready, pthread_key_create(&cleanup_key, finish_thread) == 0, memory_order_release);
#if defined(__GLIBC__)
    atomic_store_explicit(&exit_ready, __cxa_atexit(finish_process_thread, NULL, &__dso_handle) == 0, memory_order_release);
#else
    atomic_store_explicit(&exit_ready, atexit(finish_process_thread_portable) == 0, memory_order_release);
#endif
}

// Reused native IDs remain incomplete until all channels carry generations
static void note_thread_identity(uint64_t tid) {
    size_t start = (size_t)(tid % WITNESS_THREAD_LIMIT);
    for (size_t offset = 0; offset < WITNESS_THREAD_LIMIT; ++offset) {
        _Atomic uint64_t *slot = &seen_threads[(start + offset) % WITNESS_THREAD_LIMIT];
        uint64_t prior = 0;
        if (atomic_compare_exchange_strong_explicit(slot, &prior, tid, memory_order_relaxed, memory_order_relaxed)) return;
        if (prior == tid) { witness_record_dropped(); return; }
    }
    witness_record_dropped();
}

static int begin_cleanup_key_use(void) {
    unsigned users = atomic_load_explicit(&cleanup_users, memory_order_acquire);
    while (!(users & CLEANUP_STOPPED)) {
        if (atomic_compare_exchange_weak_explicit(&cleanup_users, &users, users + 1,
                                                  memory_order_acq_rel, memory_order_acquire)) return 1;
    }
    return 0;
}

static uint64_t register_thread(const char *site, int implicit) {
    thread_registered = 1;
    implicit_registration = implicit;
    size_t index = 0;
    do { thread_site[index] = site[index]; } while (site[index++] != '\0');
    note_thread_identity(witness_thread_id());
    int once_ok = pthread_once(&cleanup_once, initialize_cleanup) == 0;
    int key_ready = once_ok && atomic_load_explicit(&cleanup_ready, memory_order_acquire);
    int atexit_ready = once_ok && atomic_load_explicit(&exit_ready, memory_order_acquire);
    if (key_ready) {
        if (!begin_cleanup_key_use()) key_ready = 0;
        else {
            if (pthread_setspecific(cleanup_key, &thread_registered) != 0) witness_record_dropped();
            atomic_fetch_sub_explicit(&cleanup_users, 1, memory_order_release);
        }
    }
    if (!key_ready || !atexit_ready) witness_record_dropped();
    return witness_events_record_inner(WITNESS_THREAD_START, site, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL);
}

void witness_register_thread(const char *site) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (!thread_registered) {
        if (recorder_busy || probe_busy || thread_finished || !witness_events_valid_site(site)) witness_record_dropped();
        else {
            recorder_busy = 1;
            (void)register_thread(site, 1);
            recorder_busy = 0;
        }
    } else if (thread_finished) {
        witness_record_dropped();
        report_late_probe();
    }
    errno = saved_errno;
}

int witness_thread_registered(void) {
    return witness_recording_allowed() && thread_registered && !thread_finished;
}

static uint64_t record_event_unchecked(enum witness_kind kind, const char *site, uint64_t value, uint64_t extra,
                             const struct compare_exchange *compare, const struct atomic_rmw *rmw,
                             const struct barrier_observation *barrier, const struct comparison_observation *comparison,
                             const struct heap_observation *heap, const struct provenance_observation *provenance) {
    if (recorder_busy || thread_finished) {
        witness_record_dropped();
        if (thread_finished) report_late_probe();
        return 0;
    }
    recorder_busy = 1;
    uint64_t result = 0;
    if (!thread_registered && witness_events_valid_site(site)) result = register_thread(site, kind != WITNESS_THREAD_START);
    uint64_t losses_before = atomic_load_explicit(&witness_events_dropped, memory_order_relaxed);
    if (kind != WITNESS_THREAD_START || !thread_registered) {
        result = witness_events_record_inner(kind, site, value, extra, compare, rmw, barrier, comparison, heap, provenance);
    }
    if (kind == WITNESS_STATUS && result) {
        status_reported = 1;
        // Losses during status formatting still need a later report
        reported_drops = losses_before;
    }
    recorder_busy = 0;
    return result;
}

static uint64_t record_event(enum witness_kind kind, const char *site, uint64_t value, uint64_t extra,
                             const struct compare_exchange *compare, const struct atomic_rmw *rmw,
                             const struct barrier_observation *barrier, const struct comparison_observation *comparison,
                             const struct heap_observation *heap, const struct provenance_observation *provenance) {
    if (!witness_recording_allowed()) return 0;
    return record_event_unchecked(kind, site, value, extra, compare, rmw, barrier, comparison, heap, provenance);
}

void witness_event(enum witness_kind kind, const char *site, uint64_t value, uint64_t extra) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    // Nested guards share the native lifetime opened by the first probe
    if (kind == WITNESS_THREAD_START) {
        if (thread_depth == UINT64_MAX) {
            thread_depth_saturated = 1;
            witness_record_dropped();
            errno = saved_errno;
            return;
        }
        ++thread_depth;
    } else if (kind == WITNESS_THREAD_END) {
        if (thread_depth_saturated || thread_depth == 0) {
            witness_record_dropped();
            if (thread_finished) report_late_probe();
            errno = saved_errno;
            return;
        }
        --thread_depth;
        errno = saved_errno;
        return;
    }
    record_event_unchecked(kind, site, value, extra, NULL, NULL, NULL, NULL, NULL, NULL);
    errno = saved_errno;
}

void witness_lock_recorder_failed(void) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    witness_record_dropped();
    witness_transport_mark_loss();
    errno = saved_errno;
}

void witness_compare_exchange(const char *site, uint64_t observed, uint64_t address,
                              uint64_t expected, uint64_t desired, unsigned success,
                              unsigned success_order, unsigned failure_order, unsigned weak) {
    int saved_errno = errno;
    const struct compare_exchange compare = { expected, desired, success, success_order, failure_order, weak };
    record_event(WITNESS_COMPARE_EXCHANGE, site, observed, address, &compare, NULL, NULL, NULL, NULL, NULL);
    errno = saved_errno;
}

void witness_atomic_rmw(const char *site, uint64_t observed, uint64_t address,
                        uint64_t operand, uint64_t result, unsigned operation, unsigned order) {
    int saved_errno = errno;
    const struct atomic_rmw rmw = { operand, result, operation, order };
    record_event(WITNESS_ATOMIC_RMW, site, observed, address, NULL, &rmw, NULL, NULL, NULL, NULL);
    errno = saved_errno;
}

void witness_barrier(enum witness_kind kind, const char *site, const void *address,
                     unsigned participants, int status) {
    witness_barrier_marked(kind, site, address, participants, status, 0, 0);
}

void witness_barrier_marked(enum witness_kind kind, const char *site, const void *address,
                            unsigned participants, int status, uint64_t lifetime, uint64_t ordinal) {
    int saved_errno = errno;
    const struct barrier_observation observation = { address, participants, status, lifetime, ordinal };
    record_event(kind, site, 0, 0, NULL, NULL, &observation, NULL, NULL, NULL);
    errno = saved_errno;
}

void witness_comparison(const char *site, uint64_t left, uint64_t right,
                        unsigned width, unsigned predicate, unsigned result) {
    int saved_errno = errno;
    const struct comparison_observation observation = { left, right, width, predicate, result };
    record_event(WITNESS_COMPARISON, site, 0, 0, NULL, NULL, NULL, &observation, NULL, NULL);
    errno = saved_errno;
}

uint64_t witness_heap_allocate_layout(const char *site, uint64_t address, uint64_t size, uint64_t alignment,
                                      enum witness_heap_allocator allocator) {
    if (!address) return 0;
    int saved_errno = errno;
    const struct heap_observation observation = { .address = address, .size = size,
        .layout_size = alignment ? size : 0, .layout_alignment = alignment, .allocator = allocator };
    uint64_t recorded = record_event(WITNESS_HEAP_ALLOCATE, site, 0, 0, NULL, NULL, NULL, NULL, &observation, NULL);
    errno = saved_errno;
    return allocator != WITNESS_HEAP_ALLOCATOR_NONE ? recorded : 0;
}

uint64_t witness_heap_allocate(const char *site, uint64_t address, uint64_t size, int qualified) {
    return witness_heap_allocate_layout(site, address, size, 0,
        qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE);
}

uint64_t witness_heap_free_attempt_layout(const char *site, uint64_t address, uint64_t allocation_sequence,
                                          uint64_t allocation_thread, uint64_t layout_size, uint64_t layout_alignment,
                                          enum witness_heap_allocator allocator, unsigned reason,
                                          enum witness_heap_attempt operation) {
    int saved_errno = errno;
    const struct heap_observation observation = { .address = address, .layout_size = layout_alignment ? layout_size : 0,
        .layout_alignment = layout_alignment, .allocation_sequence = allocation_sequence,
        .allocation_thread = allocation_thread, .allocator = allocator, .realloc_reason = reason, .operation = operation };
    uint64_t recorded = record_event(WITNESS_HEAP_FREE_ATTEMPT, site, 0, 0, NULL, NULL, NULL, NULL, &observation, NULL);
    errno = saved_errno;
    return recorded;
}

uint64_t witness_heap_free_attempt(const char *site, uint64_t address, uint64_t allocation_sequence,
                                   int qualified, unsigned reason, enum witness_heap_attempt operation) {
    return witness_heap_free_attempt_layout(site, address, allocation_sequence, 0, 0, 0,
        qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE, reason, operation);
}

uint64_t witness_heap_foreign_free_attempt(const char *site, uint64_t address, uint64_t allocation_sequence,
                                           uint64_t allocation_thread, int qualified) {
    return witness_heap_free_attempt_layout(site, address, allocation_sequence, allocation_thread, 0, 0,
        qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE, 0, WITNESS_FREE_ATTEMPT);
}

uint64_t witness_heap_non_heap_free_attempt(const char *site, uint64_t address, unsigned provenance, int qualified) {
    int saved_errno = errno;
    const struct heap_observation observation = { .address = address, .allocation_sequence = 0,
        .allocator = qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE,
        .non_heap_provenance = provenance, .operation = WITNESS_FREE_ATTEMPT };
    uint64_t recorded = record_event(WITNESS_HEAP_FREE_ATTEMPT, site, 0, 0, NULL, NULL, NULL, NULL, &observation, NULL);
    errno = saved_errno;
    return recorded;
}

void witness_heap_free_complete(const char *site, uint64_t attempt_sequence, enum witness_release_outcome outcome) {
    if (!attempt_sequence) return;
    int saved_errno = errno;
    const struct heap_observation observation = { .attempt_sequence = attempt_sequence, .release_outcome = outcome };
    record_event(WITNESS_HEAP_FREE_COMPLETE, site, 0, 0, NULL, NULL, NULL, NULL, &observation, NULL);
    errno = saved_errno;
}

static void heap_access(const char *site, uint64_t address, uint64_t allocation_sequence,
                        uint64_t allocation_thread, unsigned width, unsigned mode, int atomic) {
    int saved_errno = errno;
    const struct heap_observation observation = { .address = address, .allocation_sequence = allocation_sequence,
        .allocation_thread = allocation_thread, .width = width, .mode = mode, .atomic = atomic };
    record_event(WITNESS_HEAP_ACCESS, site, 0, 0, NULL, NULL, NULL, NULL, &observation, NULL);
    errno = saved_errno;
}

void witness_heap_access(const char *site, uint64_t address, uint64_t allocation_sequence,
                         unsigned width, unsigned mode, int atomic) {
    heap_access(site, address, allocation_sequence, 0, width, mode, atomic);
}

void witness_heap_foreign_access(const char *site, uint64_t address, uint64_t allocation_sequence,
                                 uint64_t allocation_thread, unsigned width, unsigned mode, int atomic) {
    heap_access(site, address, allocation_sequence, allocation_thread, width, mode, atomic);
}

static uint64_t provenance_record(const char *site, const struct provenance_observation *observation) {
    int saved_errno = errno;
    uint64_t result = record_event(WITNESS_PROVENANCE, site, 0, 0, NULL, NULL, NULL, NULL, NULL, observation);
    errno = saved_errno;
    return result;
}

uint64_t witness_provenance_storage_begin(const char *site, uint64_t address, uint64_t size) {
    const struct provenance_observation observation = { .phase = PROVENANCE_STORAGE_BEGIN, .address = address, .size = size };
    return provenance_record(site, &observation);
}

void witness_provenance_storage_end(const char *site, struct witness_provenance_reference storage) {
    const struct provenance_observation observation = { .phase = PROVENANCE_STORAGE_END, .storage = storage };
    (void)provenance_record(site, &observation);
}

uint64_t witness_provenance_attempt(const char *site, const struct witness_provenance_attempt *attempt) {
    const struct provenance_observation observation = { .phase = PROVENANCE_ATTEMPT, .attempt = attempt };
    return provenance_record(site, &observation);
}

void witness_provenance_effect(const char *site, uint64_t attempt_sequence, uint64_t bits, int has_bits) {
    const struct provenance_observation observation = { .phase = PROVENANCE_EFFECT, .attempt_sequence = attempt_sequence,
        .bits = bits, .has_bits = has_bits };
    (void)provenance_record(site, &observation);
}

void witness_provenance_complete(const char *site, uint64_t attempt_sequence) {
    const struct provenance_observation observation = { .phase = PROVENANCE_COMPLETION, .attempt_sequence = attempt_sequence };
    (void)provenance_record(site, &observation);
}

void witness_provenance_error(const char *site, uint64_t attempt_sequence, int64_t code) {
    const struct provenance_observation observation = { .phase = PROVENANCE_ERROR, .attempt_sequence = attempt_sequence, .code = code };
    (void)provenance_record(site, &observation);
}
