#define _GNU_SOURCE
#include "witness.h"
#include "locks.h"

#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>
#include "mock-syscall.h"

#undef pthread_key_delete
extern int pthread_key_delete(pthread_key_t key);

extern uint64_t __wl_heap_allocate(uint32_t, uint64_t, uint64_t, uint32_t, uint32_t);
extern uint64_t __wl_heap_free_attempt(uint32_t, uint64_t, uint64_t, uint32_t);
extern void __wl_heap_free_complete(uint32_t, uint64_t, uint32_t);
extern uint64_t __wl_heap_realloc_attempt(uint32_t, uint64_t, uint64_t, uint64_t, uint32_t);
extern uint64_t __wl_heap_realloc_result(uint32_t, uint32_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint32_t);
extern void __wl_heap_access(uint32_t, uint64_t, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern uint64_t __wl_heap_thread_available(uint64_t);
extern uint64_t __wl_heap_thread_borrow_origin(uint64_t *);
extern uint64_t __wl_heap_thread_free_attempt(uint32_t, uint64_t, uint32_t);
extern void __wl_heap_thread_access(uint32_t, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern void __wl_heap_transfer_access(uint32_t, uint64_t, uint64_t, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern void __wl_record_memory(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t);
extern void __wl_record_compare_exchange(uint32_t, uint32_t, uint64_t, uint64_t, uint64_t, uint64_t,
                                         uint32_t, uint32_t, uint32_t, uint32_t);
extern void __wl_record_atomic_rmw(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t, uint64_t, uint64_t, uint32_t);
extern void __wl_record_comparison(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t, uint32_t);
extern void __wl_record_fence(uint32_t);
extern void __wl_record_callsite(uint32_t);
extern void __wl_record_module_load(uint32_t, uint32_t, uint64_t);
extern void __wl_record_indirect_call(uint32_t, uint64_t);

long mock_syscall(long number, ...) {
    va_list arguments;
    va_start(arguments, number);
    long result = forward_test_syscall(number, arguments, NULL);
    va_end(arguments);
    // A successful output operation may still change errno
    if (number == SYS_write) errno = ENOENT;
    return result;
}

int mock_pthread_key_delete(pthread_key_t key) {
    int result = pthread_key_delete(key);
    errno = EIO;
    return result;
}

static void check_cleanup_errno(void) {
    if (errno != EDOM) _Exit(90);
}

#define CHECK_ERRNO(call) do { errno = EDOM; (void)(call); if (errno != EDOM) return __LINE__; } while (0)

static int check_hooks(void) {
    CHECK_ERRNO(witness_thread_id());
    CHECK_ERRNO(witness_register_thread("main"));
    CHECK_ERRNO(witness_thread_registered());
    CHECK_ERRNO(witness_observation_order());
    CHECK_ERRNO(witness_record_dropped());
    CHECK_ERRNO(witness_qualify_thread_libc());
    CHECK_ERRNO(witness_qualify_c_thread_libc());
    CHECK_ERRNO(witness_event(WITNESS_READ, "site", 1, 2));
    CHECK_ERRNO(witness_compare_exchange("site", 1, 2, 3, 4, 1, 0, 0, 0));
    CHECK_ERRNO(witness_atomic_rmw("site", 1, 2, 3, 4, 0, 0));
    CHECK_ERRNO(witness_comparison("site", 1, 2, 1, 0, 0));
    CHECK_ERRNO(witness_barrier(WITNESS_BARRIER_ARRIVE, "site", NULL, 0, 0));
    CHECK_ERRNO(witness_barrier_marked(WITNESS_BARRIER_ARRIVE, "site", NULL, 0, 0, 1, 1));
    int barrier = 0;
    CHECK_ERRNO(__wl_rust_barrier_arrive("rust-wait", &barrier, 1));
    CHECK_ERRNO(__wl_rust_barrier_leave("rust-wait", &barrier, -1));
    CHECK_ERRNO(__wl_pthread_sync("sync-address", &barrier));
    CHECK_ERRNO(witness_heap_allocate("site", 1, 1, 1));
    CHECK_ERRNO(witness_heap_allocate("site", 0, 1, 1));
    CHECK_ERRNO(witness_heap_free_attempt("site", 1, 1, 1, 0, WITNESS_FREE_ATTEMPT));
    CHECK_ERRNO(witness_heap_free_complete("site", 1, WITNESS_RELEASE_OBSERVED));
    CHECK_ERRNO(witness_heap_free_complete("site", 0, WITNESS_RELEASE_OBSERVED));
    CHECK_ERRNO(witness_heap_access("site", 1, 1, 1, 0, 0));
    uint64_t origin;
    CHECK_ERRNO(witness_heap_thread_set_origin(1, 1));
    CHECK_ERRNO(witness_heap_thread_origin(&origin));
    CHECK_ERRNO(witness_heap_foreign_free_attempt("site", 1, 1, origin, 1));
    CHECK_ERRNO(witness_heap_foreign_access("site", 1, 1, origin, 1, 0, 0));
    CHECK_ERRNO(__wl_heap_thread_available(1));
    CHECK_ERRNO(__wl_heap_thread_borrow_origin(&origin));
    CHECK_ERRNO(__wl_heap_thread_free_attempt(1, 1, 0));
    CHECK_ERRNO(__wl_heap_thread_access(1, 1, 1, 0, 0, 0));
    CHECK_ERRNO(__wl_heap_transfer_access(1, 1, 1, 0, 1, 0, 0, 0));
    CHECK_ERRNO(__wl_heap_transfer_access(1, 1, 1, origin, 1, 0, 0, 0));
    CHECK_ERRNO(witness_heap_thread_set_origin(0, 0));
    CHECK_ERRNO(__wl_heap_allocate(1, 1, 1, 0, 0));
    CHECK_ERRNO(__wl_heap_allocate(1, 1, 1, 2, 0));
    CHECK_ERRNO(__wl_heap_free_attempt(1, 1, 1, 0));
    CHECK_ERRNO(__wl_heap_free_complete(1, 1, 0));
    CHECK_ERRNO(__wl_heap_free_complete(1, 0, 0));
    CHECK_ERRNO(__wl_heap_realloc_attempt(1, 1, 1, 1, 0));
    CHECK_ERRNO(__wl_heap_realloc_result(1, 2, 1, 1, 1, 1, 2, 1, 0));
    CHECK_ERRNO(__wl_heap_access(1, 1, 1, 1, 0, 0, 0));
    CHECK_ERRNO(__wl_record_memory(4, 1, 1, 1, 1));
    CHECK_ERRNO(__wl_record_compare_exchange(1, 1, 1, 1, 1, 1, 1, 0, 0, 0));
    CHECK_ERRNO(__wl_record_atomic_rmw(1, 1, 0, 1, 1, 1, 1, 0));
    CHECK_ERRNO(__wl_record_comparison(1, 1, 0, 1, 1, 1));
    CHECK_ERRNO(__wl_record_fence(1));
    CHECK_ERRNO(__wl_record_callsite(1));
    CHECK_ERRNO(__wl_record_module_load(1, 0, 0));
    CHECK_ERRNO(__wl_record_indirect_call(1, 1));
    return 0;
}

int main(void) {
    if (atexit(check_cleanup_errno) != 0) return 1;
    CHECK_ERRNO(witness_qualify_thread_libc());
    CHECK_ERRNO(witness_qualify_c_thread_libc());
    witness_event(WITNESS_THREAD_START, "main", 0, 0);
    int result = check_hooks();
    if (result) return result;
    // Reentrant bridge probes are rejected without changing errno
    errno = EDOM;
    if (!witness_probe_enter() || errno != EDOM) return 1;
    errno = EDOM;
    if (witness_probe_enter() || errno != EDOM) return 2;
    result = check_hooks();
    CHECK_ERRNO(witness_probe_leave());
    if (result) return result;
    (void)close(3);
    result = check_hooks();
    witness_event(WITNESS_THREAD_END, "main", 0, 0);
    errno = EDOM;
    return result;
}
