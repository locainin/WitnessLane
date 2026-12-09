#define _GNU_SOURCE
#include "witness.h"

#include <stdint.h>
#include <sys/syscall.h>
#include <unistd.h>
#include "mock-syscall.h"

extern void __wl_record_memory(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t);

static int armed;

static void before_write(const void *buffer, size_t count) {
    (void)buffer;
    (void)count;
    if (armed) {
        armed = 0;
        __wl_record_memory(4, 1000001, 8, 7, 8);
    }
}

long mock_syscall(long number, ...) {
    va_list arguments;
    va_start(arguments, number);
    long result = forward_test_syscall(number, arguments, before_write);
    va_end(arguments);
    return result;
}

int main(void) {
    witness_event(WITNESS_THREAD_START, "main", 0, 0);
    armed = 1;
    witness_event(WITNESS_STATUS, "main", 0, 0);
    witness_event(WITNESS_THREAD_END, "main", 0, 0);
    return 0;
}
