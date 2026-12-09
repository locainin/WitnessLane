// Exercises the recorder with real mutex lifetimes and shared lock IDs
#include "locks.c"

#include <semaphore.h>
#include <string.h>
#include <time.h>

static int delayed_create(pthread_t *thread, const pthread_attr_t *attributes,
                          void *(*start_routine)(void *), void *argument);
#define pthread_create delayed_create
#include "lock-threads.c"
#undef pthread_create

#define LARGE_REGISTRY 16384U
#define LOOKUPS 8000U
#define WORKERS 8U
#define LOCKS_PER_WORKER 16U
#define ROUNDS 4U

static pthread_mutex_t mutexes[LARGE_REGISTRY];
static uint32_t rust_words[WORKERS][LOCKS_PER_WORKER];
static pthread_barrier_t start;
static sem_t lookup_done;
static int delay_creation;
static int completed_before_return;

static int delayed_create(pthread_t *thread, const pthread_attr_t *attributes,
                          void *(*start_routine)(void *), void *argument) {
    int result = pthread_create(thread, attributes, start_routine, argument);
    if (result == 0 && delay_creation) {
        struct timespec deadline;
        if (clock_gettime(CLOCK_REALTIME, &deadline) != 0) return result;
        deadline.tv_sec += 2;
        completed_before_return = sem_timedwait(&lookup_done, &deadline) == 0;
    }
    return result;
}

static uint64_t cpu_time(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &now) != 0) return 0;
    return (uint64_t)now.tv_sec * UINT64_C(1000000000) + (uint64_t)now.tv_nsec;
}

static int create_identity(unsigned index) {
    struct lock_entry *entry = lock_identity(&mutexes[index], sizeof(mutexes[index]), "registry", NULL, 0, 0, 0);
    if (entry == NULL) return 1;
    release_lock_entry(entry);
    return 0;
}

static uint64_t time_lookup(unsigned index) {
    uint64_t begin = cpu_time();
    for (unsigned iteration = 0; iteration < LOOKUPS; ++iteration) {
        if (create_identity(index) != 0) return 0;
    }
    uint64_t end = cpu_time();
    return end > begin ? end - begin : 0;
}

static int shape(void) {
    for (unsigned index = 0; index < LARGE_REGISTRY; ++index) {
        if (create_identity(index) != 0) return 1;
    }
    uint64_t newest = time_lookup(LARGE_REGISTRY - 1);
    uint64_t oldest = time_lookup(0);
    if (newest == 0 || oldest == 0) return 2;
    printf("oldest=%" PRIu64 " newest=%" PRIu64 "\n", oldest, newest);
    return 0;
}

static int capacity(void) {
    const unsigned limit = 320U;
    errno = EDOM;
    for (unsigned index = 0; index <= limit; ++index) {
        if (witness_mutex_init(&mutexes[index], NULL, "capacity") != 0 || errno != EDOM) return 1;
    }
    if (known_lock_id(&mutexes[limit], sizeof(mutexes[limit]), "capacity", 1) != 0) return 2;
    uint64_t first = known_lock_id(&mutexes[0], sizeof(mutexes[0]), "capacity", 1);
    if (witness_mutex_destroy(&mutexes[0], "capacity") != 0 ||
        witness_mutex_init(&mutexes[0], NULL, "reinit") != 0 ||
        known_lock_id(&mutexes[0], sizeof(mutexes[0]), "reinit", 1) == 0 ||
        known_lock_id(&mutexes[0], sizeof(mutexes[0]), "reinit", 1) == first ||
        witness_mutex_destroy(&mutexes[0], "capacity") != 0) return 3;
    for (unsigned index = 1; index <= WITNESS_DESTROYED_TOMBSTONES; ++index) {
        if (witness_mutex_destroy(&mutexes[index], "capacity") != 0 || errno != EDOM) return 3;
    }
    if (known_lock_id(&mutexes[0], sizeof(mutexes[0]), "capacity", 1) != 0 ||
        known_lock_id(&mutexes[1], sizeof(mutexes[1]), "capacity", 1) == 0) return 4;
    uint64_t old = known_lock_id(&mutexes[128], sizeof(mutexes[128]), "capacity", 1);
    if (witness_mutex_init(&mutexes[128], NULL, "reinit") != 0 ||
        known_lock_id(&mutexes[128], sizeof(mutexes[128]), "reinit", 1) == old ||
        witness_mutex_destroy(&mutexes[128], "reinit") != 0) return 5;
    if (witness_mutex_lock(&mutexes[limit], "recovered") != 0 ||
        witness_mutex_unlock(&mutexes[limit], "recovered") != 0 || errno != EDOM) return 6;
    if (known_lock_id(&mutexes[limit], sizeof(mutexes[limit]), "recovered", 1) == 0) return 7;
    if (witness_mutex_destroy(&mutexes[257], "capacity") != 0 ||
        known_lock_id(&mutexes[1], sizeof(mutexes[1]), "capacity", 1) != 0 ||
        known_lock_id(&mutexes[2], sizeof(mutexes[2]), "capacity", 1) == 0) return 8;
    return 0;
}

static int pinned(void) {
    if (witness_mutex_init(&mutexes[0], NULL, "pinned") != 0) return 1;
    struct lock_entry *old = lock_identity(&mutexes[0], sizeof(mutexes[0]), "pinned", NULL, 0, 0, 1);
    if (old == NULL) return 2;
    uint64_t old_id = old->id;
    if (witness_mutex_destroy(&mutexes[0], "pinned") != 0 ||
        witness_mutex_init(&mutexes[0], NULL, "pinned") != 0) return 3;
    struct lock_entry *current = lock_identity(&mutexes[0], sizeof(mutexes[0]), "pinned", NULL, 0, 0, 1);
    if (current == NULL || current == old || current->id == old_id || old->id != old_id) return 4;
    release_lock_entry(current);
    release_lock_entry(old);
    return witness_mutex_destroy(&mutexes[0], "pinned");
}

static int id_overflow(void) {
    atomic_store_explicit(&next_lock_id, UINT64_MAX - 1, memory_order_relaxed);
    errno = EDOM;
    if (witness_mutex_init(&mutexes[0], NULL, "overflow") != 0 ||
        known_lock_id(&mutexes[0], sizeof(mutexes[0]), "overflow", 1) != UINT64_MAX) return 1;
    __wl_rust_mutex_site("overflow");
    if (__wl_rust_mutex_request(&rust_words[0][0], 1) != 0 || errno != EDOM ||
        atomic_load_explicit(&next_lock_id, memory_order_relaxed) != UINT64_MAX) return 2;
    return 0;
}

static void *independent_lookup(void *unused) {
    (void)unused;
    int result = create_identity(0);
    if (sem_post(&lookup_done) != 0) return (void *)(uintptr_t)1;
    return (void *)(uintptr_t)(unsigned)result;
}

static int independence(void) {
    if (create_identity(0) != 0 || sem_init(&lookup_done, 0, 0) != 0) return 1;
    if (!witness_locks_registry_lock()) return 2;
    pthread_t thread;
    if (pthread_create(&thread, NULL, independent_lookup, NULL) != 0) return 3;
    struct timespec deadline;
    if (clock_gettime(CLOCK_REALTIME, &deadline) != 0) return 4;
    deadline.tv_sec += 2;
    int completed = sem_timedwait(&lookup_done, &deadline);
    witness_locks_registry_unlock();
    void *result = NULL;
    if (pthread_join(thread, &result) != 0 || sem_destroy(&lookup_done) != 0) return 5;
    return completed == 0 && result == NULL ? 0 : 6;
}

static void *early_worker(void *unused) {
    (void)unused;
    int result = witness_mutex_init(&mutexes[0], NULL, "early") ||
        witness_mutex_lock(&mutexes[0], "early") || witness_mutex_unlock(&mutexes[0], "early");
    if (sem_post(&lookup_done) != 0) return (void *)(uintptr_t)1;
    if (!result) result = witness_mutex_destroy(&mutexes[0], "early");
    return (void *)(uintptr_t)(unsigned)result;
}

static int early_creation(void) {
    if (sem_init(&lookup_done, 0, 0) != 0) return 1;
    delay_creation = 1;
    pthread_t thread;
    if (witness_thread_create(&thread, NULL, early_worker, NULL, "early") != 0) return 2;
    void *result = NULL;
    if (witness_thread_join(thread, &result, "join") != 0 || sem_destroy(&lookup_done) != 0) return 3;
    return completed_before_return && result == NULL ? 0 : 4;
}

static void *worker(void *argument) {
    unsigned worker_index = *(const unsigned *)argument;
    int barrier = pthread_barrier_wait(&start);
    if (barrier != 0 && barrier != PTHREAD_BARRIER_SERIAL_THREAD) return (void *)(uintptr_t)1;
    errno = EDOM;
    for (unsigned round = 0; round < ROUNDS; ++round) {
        for (unsigned index = 0; index < LOCKS_PER_WORKER; ++index) {
            pthread_mutex_t *mutex = &mutexes[worker_index * LOCKS_PER_WORKER + index];
            uint32_t *word = &rust_words[worker_index][index];
            if (witness_mutex_init(mutex, NULL, "concurrent") != 0 ||
                witness_mutex_lock(mutex, "concurrent") != 0 ||
                witness_mutex_unlock(mutex, "concurrent") != 0 ||
                witness_mutex_destroy(mutex, "concurrent") != 0 || errno != EDOM) return (void *)(uintptr_t)2;
            __wl_rust_mutex_site("concurrent");
            uint64_t id = __wl_rust_mutex_request(word, 1);
            if (id == 0) return (void *)(uintptr_t)3;
            __wl_rust_mutex_result(id, word, 1);
            __wl_rust_mutex_release(word);
            __wl_rust_mutex_released(word);
            if (errno != EDOM) return (void *)(uintptr_t)4;
        }
    }
    return NULL;
}

static int concurrent(void) {
    pthread_t threads[WORKERS];
    unsigned indices[WORKERS];
    if (pthread_barrier_init(&start, NULL, WORKERS) != 0) return 1;
    for (unsigned index = 0; index < WORKERS; ++index) {
        indices[index] = index;
        if (pthread_create(&threads[index], NULL, worker, &indices[index]) != 0) return 2;
    }
    for (unsigned index = 0; index < WORKERS; ++index) {
        void *result = NULL;
        if (pthread_join(threads[index], &result) != 0 || result != NULL) return 3;
    }
    return pthread_barrier_destroy(&start) == 0 ? 0 : 4;
}

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    if (strcmp(argv[1], "shape") == 0) return shape();
    if (strcmp(argv[1], "capacity") == 0) return capacity();
    if (strcmp(argv[1], "pinned") == 0) return pinned();
    if (strcmp(argv[1], "id-overflow") == 0) return id_overflow();
    if (strcmp(argv[1], "independence") == 0) return independence();
    if (strcmp(argv[1], "early-creation") == 0) return early_creation();
    if (strcmp(argv[1], "concurrent") == 0) return concurrent();
    return 1;
}
