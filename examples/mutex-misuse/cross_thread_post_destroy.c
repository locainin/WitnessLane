#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;

static void *destroyer(void *arg) {
    (void)arg;
    if (pthread_mutex_destroy(&m) != 0) abort();
    return NULL;
}

int main(void) {
    pthread_t t;
    if (pthread_create(&t, NULL, destroyer, NULL) != 0) abort();
    if (pthread_join(t, NULL) != 0) abort();
    // Use after destroy on a different thread after join!
    int r = pthread_mutex_lock(&m);
    if (r == 0) pthread_mutex_unlock(&m);
    return 0;
}
