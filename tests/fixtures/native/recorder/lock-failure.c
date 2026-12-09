#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>

#include "locks.h"
#include "witness.h"

static int fail_malloc;
static int fail_calloc;

void *__real_malloc(size_t size);
void *__real_calloc(size_t count, size_t size);

void *__wrap_malloc(size_t size) {
    if (fail_malloc) { fail_malloc = 0; errno = ENOMEM; return NULL; }
    return __real_malloc(size);
}

void *__wrap_calloc(size_t count, size_t size) {
    if (fail_calloc) { fail_calloc = 0; errno = ENOMEM; return NULL; }
    return __real_calloc(count, size);
}

static void *worker(void *argument) { return argument; }

int main(int argc, char **argv) {
    const struct rlimit no_core = {0, 0};
    if (argc != 2 || setrlimit(RLIMIT_CORE, &no_core) != 0) return 2;
    witness_register_thread("main");
    if (strcmp(argv[1], "application") == 0) abort();
    if (strcmp(argv[1], "capacity") == 0 || strcmp(argv[1], "full-event") == 0 || strcmp(argv[1], "broken-event") == 0) {
        static pthread_mutex_t first = PTHREAD_MUTEX_INITIALIZER;
        if (witness_mutex_lock(&first, "main") != 0 || witness_mutex_unlock(&first, "main") != 0) return 3;
    }
    if (strcmp(argv[1], "full-event") == 0 || strcmp(argv[1], "broken-event") == 0) {
        int pipe_fds[2];
        if (pipe(pipe_fds) != 0 || dup2(pipe_fds[1], 3) != 3) return 3;
        close(pipe_fds[1]);
        if (strcmp(argv[1], "broken-event") == 0) close(pipe_fds[0]);
        else {
            int flags = fcntl(3, F_GETFL);
            if (flags < 0 || fcntl(3, F_SETFL, flags | O_NONBLOCK) != 0) return 4;
            char bytes[4096] = {0};
            while (write(3, bytes, sizeof(bytes)) > 0) {}
            if (errno != EAGAIN || fcntl(3, F_SETFL, flags) != 0) return 5;
        }
    }
    if (strcmp(argv[1], "calloc") == 0) {
        pthread_t thread;
        fail_calloc = 1;
        int result = witness_thread_create(&thread, NULL, worker, NULL, "main");
        return result == 0 ? pthread_join(thread, NULL) : result;
    }
    pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
    if (strcmp(argv[1], "malloc") == 0) fail_malloc = 1;
    return witness_mutex_lock(&mutex, "main");
}
