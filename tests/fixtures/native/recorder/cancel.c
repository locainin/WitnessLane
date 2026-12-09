#include <pthread.h>
#include <stddef.h>
#include <string.h>

#ifdef WITNESS_TEST_RECORDER
#include "locks.h"
#include "witness.h"
#endif

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static int finished;

static void *worker(void *argument) {
    const char *mode = argument;
    int disabled = strstr(mode, "-disabled") != NULL;
    if (pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, NULL) != 0) return NULL;
    if (pthread_cancel(pthread_self()) != 0) return NULL;
    if (!disabled && pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, NULL) != 0) return NULL;

    // Recorder output must not consume the pending cancellation
    if (strncmp(mode, "event", 5) == 0) {
#ifdef WITNESS_TEST_RECORDER
        witness_event(WITNESS_READ, "event", 1, 0);
#endif
    } else {
#ifdef WITNESS_TEST_RECORDER
        if (witness_mutex_lock(&mutex, "lock") != 0) return NULL;
        if (witness_mutex_unlock(&mutex, "unlock") != 0) return NULL;
#else
        if (pthread_mutex_lock(&mutex) != 0) return NULL;
        if (pthread_mutex_unlock(&mutex) != 0) return NULL;
#endif
    }

    // Each probe must restore the state it found
    int previous;
    if (pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, &previous) != 0 ||
        previous != (disabled ? PTHREAD_CANCEL_DISABLE : PTHREAD_CANCEL_ENABLE)) return NULL;
    if (pthread_setcancelstate(previous, NULL) != 0) return NULL;
    // An enabled application cancellation point must still receive the request
    if (strstr(mode, "-cancel") != NULL) pthread_testcancel();
    return &finished;
}

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    pthread_t thread;
#ifdef WITNESS_TEST_RECORDER
    if (witness_thread_create(&thread, NULL, worker, argv[1], "create") != 0) return 2;
#else
    if (pthread_create(&thread, NULL, worker, argv[1]) != 0) return 2;
#endif
    void *result = NULL;
#ifdef WITNESS_TEST_RECORDER
    if (witness_thread_join(thread, &result, "join") != 0) return 3;
#else
    if (pthread_join(thread, &result) != 0) return 3;
#endif
    int canceled = strstr(argv[1], "-cancel") != NULL && strstr(argv[1], "-disabled") == NULL;
    return result == (canceled ? PTHREAD_CANCELED : &finished) ? 0 : 4;
}
