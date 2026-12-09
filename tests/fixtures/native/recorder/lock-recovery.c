// The fixture injects failures into the recorder's private registry
#include "locks.c"
#include "lock-threads.c"

#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int fail_malloc;
static int fail_calloc;
static int fail_registry_lock;
static int fail_registry_unlock;
static pthread_mutex_t *fault_mutex;
void *__real_malloc(size_t size);
void *__real_calloc(size_t count, size_t size);
int __real_pthread_mutex_lock(pthread_mutex_t *mutex);
int __real_pthread_mutex_unlock(pthread_mutex_t *mutex);

void *__wrap_malloc(size_t size) {
    if (fail_malloc) { fail_malloc = 0; errno = ENOMEM; return NULL; }
    return __real_malloc(size);
}

void *__wrap_calloc(size_t count, size_t size) {
    if (fail_calloc) { fail_calloc = 0; errno = ENOMEM; return NULL; }
    return __real_calloc(count, size);
}

int __wrap_pthread_mutex_lock(pthread_mutex_t *mutex) {
    if ((mutex == &registry_lock || mutex == fault_mutex) && fail_registry_lock) { fail_registry_lock = 0; return EAGAIN; }
    return __real_pthread_mutex_lock(mutex);
}

int __wrap_pthread_mutex_unlock(pthread_mutex_t *mutex) {
    if ((mutex == &registry_lock || mutex == fault_mutex) && fail_registry_unlock) {
        fail_registry_unlock = 0;
        if (__real_pthread_mutex_unlock(mutex) != 0) return EINVAL;
        return EINVAL;
    }
    return __real_pthread_mutex_unlock(mutex);
}

static void *worker(void *argument) { return argument; }

int main(int argc, char **argv) {
    if (argc != 3) return 1;
    const char *mode = argv[1];
    witness_register_thread("main");
    if (strcmp(mode, "calloc") == 0 || strcmp(mode, "thread-token") == 0) {
        pthread_t thread;
        if (strcmp(mode, "calloc") == 0) fail_calloc = 1;
        else next_thread_token = UINT64_MAX;
        errno = EDOM;
        if (witness_thread_create(&thread, NULL, worker, &argc, "worker") != 0 || errno != EDOM) return 2;
        void *result = NULL;
        if (witness_thread_join(thread, &result, "main") != 0 || result != &argc) return 3;
    } else {
        pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
        if (strcmp(mode, "malloc") == 0) fail_malloc = 1;
        if (strcmp(mode, "capacity") == 0) allocated_entries = WITNESS_MUTEX_LIMIT;
        if (strcmp(mode, "lock-id") == 0) next_lock_id = UINT64_MAX;
        if (strcmp(mode, "sequence") == 0) sequence = UINT64_MAX;
        if (strcmp(mode, "registry-lock") == 0) fail_registry_lock = 1;
        if (strcmp(mode, "registry-unlock") == 0) fail_registry_unlock = 1;
        if (strcmp(mode, "shard-lock") == 0 || strcmp(mode, "shard-unlock") == 0) {
            fault_mutex = bucket_mutex(lock_bucket(&mutex));
            if (strcmp(mode, "shard-lock") == 0) fail_registry_lock = 1;
            else fail_registry_unlock = 1;
        }
        if (strcmp(mode, "pool-lock") == 0 || strcmp(mode, "pool-unlock") == 0) {
            fault_mutex = &pool_lock;
            if (strcmp(mode, "pool-lock") == 0) fail_registry_lock = 1;
            else fail_registry_unlock = 1;
        }
        if (strcmp(mode, "size") == 0) {
            struct lock_entry *entry = lock_identity(&mutex, sizeof(mutex) - 1, "main", NULL, 0, 0, 0);
            if (entry == NULL) return 4;
            release_lock_entry(entry);
        }
        if (strcmp(mode, "references") == 0) {
            struct lock_entry *entry = lock_identity(&mutex, sizeof(mutex), "main", NULL, 0, 0, 0);
            if (entry == NULL) return 5;
            release_lock_entry(entry);
            atomic_store_explicit(&entry->references, UINT_MAX, memory_order_relaxed);
        }
        errno = EDOM;
        if (witness_mutex_lock(&mutex, strcmp(mode, "site") == 0 ? "Bad Site" : "main") != 0 || errno != EDOM) return 6;
        if (witness_mutex_unlock(&mutex, "main") != 0 || errno != EDOM) return 7;
        if (witness_mutex_destroy(&mutex, "main") != 0 || errno != EDOM) return 8;
    }
    if (strcmp(argv[2], "early") == 0) _exit(0);
    return 0;
}
