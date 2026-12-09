#define _GNU_SOURCE
#include "witness.h"

#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#ifdef WL_REUSE_TID
#include "mock-syscall.h"
#endif

extern uint64_t __wl_heap_allocate(uint32_t, uint64_t, uint64_t, uint32_t, uint32_t);
extern uint64_t __wl_heap_free_attempt(uint32_t, uint64_t, uint64_t, uint32_t);
extern void __wl_heap_free_complete(uint32_t, uint64_t, uint32_t);
extern void __wl_heap_access(uint32_t, uint64_t, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern void __wl_record_memory(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t);

#ifdef WL_FAIL_KEY
int mock_pthread_key_create(pthread_key_t *key, void (*destructor)(void *)) {
    (void)key;
    (void)destructor;
    return EAGAIN;
}
#endif

#ifdef WL_FAIL_DELETE
int mock_pthread_key_delete(pthread_key_t key) {
    (void)key;
    return EINVAL;
}
#endif

#ifdef WL_REUSE_TID
uint64_t __wrap_witness_transport_thread_id(void) { return 42; }

long mock_syscall(long number, ...) {
    if (number == SYS_gettid) return 42;
    va_list arguments;
    va_start(arguments, number);
    long result = forward_test_syscall(number, arguments, NULL);
    va_end(arguments);
    return result;
}
#endif

static void *worker(void *argument) {
    int mode = *(const int *)argument;
    if (mode == 1) witness_event(WITNESS_THREAD_START, "worker", 0, 0);
    if (mode == 2) __wl_record_memory(5, 1000005, 8, 0, 8);
    witness_event(WITNESS_SCOPE_ENTER, "worker-scope", 0, 0);
    uint64_t *value = malloc(sizeof(*value));
    if (!value) abort();
    uint64_t address = (uint64_t)(uintptr_t)value;
    errno = EDOM;
    uint64_t allocation = __wl_heap_allocate(1000001, address, sizeof(*value), 0, 0);
    __wl_heap_access(1000002, address, allocation, sizeof(*value), 1, 0, 0);
    *value = 42;
    __wl_record_memory(5, 1000003, sizeof(*value), *value, address);
    uint64_t attempt = __wl_heap_free_attempt(1000004, address, allocation, 0);
    free(value);
    __wl_heap_free_complete(1000004, attempt, 0);
    witness_event(WITNESS_SCOPE_EXIT, "worker-scope", 0, 0);
    if (mode == 1) witness_event(WITNESS_THREAD_END, "worker", 0, 0);
    return errno == EDOM ? NULL : argument;
}

int main(void) {
    witness_event(WITNESS_THREAD_START, "main", 0, 0);
    const int modes[] = { 0, 1, 2 };
    pthread_t threads[3];
    for (unsigned index = 0; index < 3; ++index) {
        if (pthread_create(&threads[index], NULL, worker, (void *)&modes[index]) != 0) return 1;
    }
    for (unsigned index = 0; index < 3; ++index) {
        void *result = NULL;
        if (pthread_join(threads[index], &result) != 0 || result != NULL) return 2;
    }
    witness_event(WITNESS_STATUS, "main", 0, 0);
    witness_event(WITNESS_THREAD_END, "main", 0, 0);
    return 0;
}
