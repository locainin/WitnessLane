// Forward recorder syscalls while allowing a test to inspect written records
#ifndef WITNESS_TEST_MOCK_SYSCALL_H
#define WITNESS_TEST_MOCK_SYSCALL_H

#include <errno.h>
#include <stdarg.h>
#include <stddef.h>
#include <sys/syscall.h>
#include <unistd.h>

static long forward_test_syscall(long number, va_list arguments, void (*on_write)(const void *, size_t)) {
    if (number == SYS_gettid) return (long)gettid();
    if (number != SYS_write) { errno = ENOSYS; return -1; }
    int fd = va_arg(arguments, int);
    const void *buffer = va_arg(arguments, const void *);
    size_t count = va_arg(arguments, size_t);
    if (on_write != NULL) on_write(buffer, count);
    return (long)write(fd, buffer, count);
}

#endif
