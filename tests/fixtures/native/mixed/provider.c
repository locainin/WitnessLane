#define _GNU_SOURCE
#include "witness.h"

#include <errno.h>
#include <link.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

// Replaced bindings show which functions the receipt trusts
#define STOP() _Exit(99)
int __wrap_pthread_barrier_init(pthread_barrier_t *p, const pthread_barrierattr_t *a, unsigned n) {
    (void)p; (void)a; (void)n; STOP();
}
int __wrap_pthread_barrier_wait(pthread_barrier_t *p) { (void)p; STOP(); }
int __wrap_pthread_barrier_destroy(pthread_barrier_t *p) { (void)p; STOP(); }
int __wrap_pthread_barrierattr_getpshared(const pthread_barrierattr_t *a, int *v) { (void)a; (void)v; STOP(); }
int __wrap_pthread_mutex_init(pthread_mutex_t *p, const pthread_mutexattr_t *a) { (void)p; (void)a; STOP(); }
int __wrap_pthread_mutex_destroy(pthread_mutex_t *p) { (void)p; STOP(); }
int __wrap_pthread_mutex_trylock(pthread_mutex_t *p) { (void)p; STOP(); }
int __wrap_pthread_mutexattr_init(pthread_mutexattr_t *a) { (void)a; STOP(); }
int __wrap_pthread_mutexattr_settype(pthread_mutexattr_t *a, int v) { (void)a; (void)v; STOP(); }
int __wrap_pthread_mutexattr_destroy(pthread_mutexattr_t *a) { (void)a; STOP(); }
int __wrap_pthread_mutexattr_gettype(const pthread_mutexattr_t *a, int *v) { (void)a; (void)v; STOP(); }
int __wrap_pthread_mutexattr_getpshared(const pthread_mutexattr_t *a, int *v) { (void)a; (void)v; STOP(); }
int __wrap_pthread_mutexattr_getrobust(const pthread_mutexattr_t *a, int *v) { (void)a; (void)v; STOP(); }
int __wrap_pthread_mutexattr_getprotocol(const pthread_mutexattr_t *a, int *v) { (void)a; (void)v; STOP(); }
int __wrap_pthread_join(pthread_t thread, void **result) { (void)thread; (void)result; STOP(); }
int __wrap_dl_iterate_phdr(int (*callback)(struct dl_phdr_info *, size_t, void *), void *context) {
    (void)callback; (void)context; STOP();
}
void *__wrap_malloc(size_t n) { (void)n; STOP(); }
void *__wrap_calloc(size_t n, size_t s) { (void)n; (void)s; STOP(); }
void __wrap_free(void *p) { (void)p; STOP(); }
pid_t __wrap_getpid(void) { return (pid_t)syscall(SYS_getpid); }
int __wrap_snprintf(char *s, size_t n, const char *format, ...) { (void)s; (void)n; (void)format; STOP(); }
ssize_t __wrap_write(int fd, const void *p, size_t n) { (void)fd; (void)p; (void)n; STOP(); }
#undef STOP

static void *worker(void *unused) {
    (void)unused;
    witness_qualify_c_thread_libc();
    witness_event(WITNESS_THREAD_START, "worker", 0, 0);
    witness_event(WITNESS_THREAD_END, "worker", 0, 0);
    return NULL;
}

int main(int argc, char **argv) {
    char mode = argc > 1 ? argv[1][0] : 'm';
    errno = EDOM;
    if (mode == 'p') (void)witness_observation_order();
    if (mode == 'd') witness_event(WITNESS_THREAD_START, "early", 0, 0);
    if (mode == 'l') witness_qualify_thread_libc();
    else if (mode != 'w') witness_qualify_c_thread_libc();
    if (errno != EDOM) return 10;

    if (mode == 'f') {
        pid_t child = fork();
        if (child < 0) return 11;
        if (child == 0) {
            witness_event(WITNESS_THREAD_START, "child", 0, 0);
            _Exit(0);
        }
        int status;
        if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status)) return 12;
    }
    if (mode == 'w') {
        pthread_t thread;
        if (pthread_create(&thread, NULL, worker, NULL) || pthread_join(thread, NULL)) return 13;
    }
    if (mode != 'd') witness_event(WITNESS_THREAD_START, "main", 0, 0);
    witness_event(WITNESS_THREAD_END, "main", 0, 0);
    return 0;
}
