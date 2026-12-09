// Uses valid mutex lifetimes and synthetic results after destruction
// Keeps native operations on destroyed objects out of the test process

#include "locks.c"
#include <string.h>

int __real_pthread_mutex_lock(pthread_mutex_t *);
int __real_pthread_mutex_destroy(pthread_mutex_t *);

static union {
    pthread_mutex_t first;
    pthread_mutex_t second;
} storage;
static int synthetic;

int __wrap_pthread_mutex_lock(pthread_mutex_t *mutex) {
    if (synthetic && mutex == &storage.first) return EINVAL;
    return __real_pthread_mutex_lock(mutex);
}

int __wrap_pthread_mutex_destroy(pthread_mutex_t *mutex) {
    if (synthetic && mutex == &storage.first) return synthetic == 2 ? EBUSY : EINVAL;
    return __real_pthread_mutex_destroy(mutex);
}

int main(int argc, char **argv) {
    if (argc != 2 || witness_mutex_init(&storage.first, NULL, "init-first") != 0) return EXIT_FAILURE;

    if (strcmp(argv[1], "destroy-busy") == 0) {
        if (witness_mutex_lock(&storage.first, "lock-before") != 0) return EXIT_FAILURE;
        synthetic = 2;
        int result = mutex_destroy(&storage.first, "destroy-busy", 0);
        synthetic = 0;
        if (witness_mutex_unlock(&storage.first, "unlock-before") != 0 ||
            witness_mutex_destroy(&storage.first, "destroy") != 0) return EXIT_FAILURE;
        return result == EBUSY ? EXIT_SUCCESS : EXIT_FAILURE;
    }
    if (mutex_destroy(&storage.first, "destroy-first", 1) != 0) return EXIT_FAILURE;

    if (strcmp(argv[1], "lock-after") == 0) {
        synthetic = 1;
        return mutex_acquire(&storage.first, "lock-after", "pthread-default", 1, 1, 1) == EINVAL ? EXIT_SUCCESS : EXIT_FAILURE;
    }
    if (strcmp(argv[1], "double-destroy") == 0) {
        synthetic = 1;
        return mutex_destroy(&storage.first, "destroy-second", 1) == EINVAL ? EXIT_SUCCESS : EXIT_FAILURE;
    }
    if (strcmp(argv[1], "reinit-observed") == 0) {
        if (witness_mutex_init(&storage.second, NULL, "init-second") != 0 ||
            witness_mutex_lock(&storage.second, "lock-reinit") != 0 ||
            witness_mutex_unlock(&storage.second, "unlock-reinit") != 0 ||
            witness_mutex_destroy(&storage.second, "destroy-reinit") != 0) return EXIT_FAILURE;
        return EXIT_SUCCESS;
    }
    if (strcmp(argv[1], "reinit-unobserved") == 0) {
        if (pthread_mutex_init(&storage.second, NULL) != 0 ||
            witness_mutex_lock(&storage.second, "lock-reinit") != 0 ||
            witness_mutex_unlock(&storage.second, "unlock-reinit") != 0 ||
            witness_mutex_destroy(&storage.second, "destroy-reinit") != 0) return EXIT_FAILURE;
        return EXIT_SUCCESS;
    }
    return EXIT_FAILURE;
}
