#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#include "locks.h"
#include "witness.h"

#if !defined(INTERPOSE_EXIT)
static int initialized;
static int intercepted;

// Application wrappers may rely on state prepared by their constructor
__attribute__((constructor))
static void initialize_interposer(void) {
    initialized = 1;
}
#endif

#if defined(INTERPOSE_OPEN)
int open(const char *path, int flags, ...) {
    if (!initialized) {
        errno = EAGAIN;
        return -1;
    }
    ++intercepted;
    mode_t mode = 0;
    if ((flags & O_CREAT) || (flags & O_TMPFILE) == O_TMPFILE) {
        va_list arguments;
        va_start(arguments, flags);
        mode = va_arg(arguments, mode_t);
        va_end(arguments);
    }
    return (int)syscall(SYS_openat, AT_FDCWD, path, flags, mode);
}
#elif defined(INTERPOSE_FSTAT)
int fstat(int fd, struct stat *info) {
    if (!initialized) {
        errno = EAGAIN;
        return -1;
    }
    ++intercepted;
    return (int)syscall(SYS_fstat, fd, info);
}
#elif defined(INTERPOSE_SYSCALL)
// This application only permits the two system calls it uses through syscall
long syscall(long number, ...) {
    if (!initialized) {
        errno = EAGAIN;
        return -1;
    }
    ++intercepted;
    if (number == SYS_getpid) return getpid();
    if (number == SYS_gettid) return gettid();
    errno = ENOSYS;
    return -1;
}
#elif defined(INTERPOSE_EXIT)
_Noreturn void _exit(int status) {
    (void)status;
    _Exit(42);
}
#else
#error expected an interposer mode
#endif

int main(int argc, char **argv) {
#if defined(INTERPOSE_EXIT)
    if (argc == 2 && strcmp(argv[1], "exit") == 0) _exit(0);
#endif
    if (argc != 1) return 1;
    int fd = open(argv[0], O_RDONLY);
    if (fd < 0) return 2;
    struct stat info;
    if (fstat(fd, &info) != 0 || close(fd) != 0) return 3;
#if defined(INTERPOSE_SYSCALL)
    if (syscall(SYS_getpid) != getpid()) return 4;
#endif
#if !defined(INTERPOSE_EXIT)
    if (!intercepted) return 5;
#endif

    // Exercise both channels after the application wrappers are ready
    witness_event(WITNESS_READ, "bootstrap", 29, 0);
    pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
    if (witness_mutex_lock(&mutex, "bootstrap") != 0) return 6;
    if (witness_mutex_unlock(&mutex, "bootstrap") != 0) return 7;
    return 0;
}
