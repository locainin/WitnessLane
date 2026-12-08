#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static uint32_t shared = 0;

static void *w1(void *arg) {
    (void)arg;
    pthread_mutex_lock(&mu);
    shared = 1;
    pthread_mutex_unlock(&mu);
    return NULL;
}

static void *w2(void *arg) {
    (void)arg;
    // Bug: forgot to lock mu!
    shared = 2;
    return NULL;
}

int main(void) {
    pthread_t t1, t2;
    if (pthread_create(&t1, NULL, w1, NULL) != 0) abort();
    if (pthread_create(&t2, NULL, w2, NULL) != 0) abort();
    if (pthread_join(t1, NULL) != 0) abort();
    if (pthread_join(t2, NULL) != 0) abort();
    return 0;
}
