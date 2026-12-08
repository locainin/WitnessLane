#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>

static _Atomic int ready = 0;
static int *payload = NULL;

static void *consumer(void *arg) {
    (void)arg;
    while (atomic_load_explicit(&ready, memory_order_acquire) == 0) {}
    int v = payload[0] + payload[1];
    free(payload);
    return v == 30 ? (void *)1 : NULL;
}

int main(void) {
    pthread_t t;
    pthread_create(&t, NULL, consumer, NULL);
    int *p = (int *)malloc(2 * sizeof(int));
    p[0] = 10;
    p[1] = 20;
    payload = p;
    atomic_store_explicit(&ready, 1, memory_order_release);
    void *ret = NULL;
    pthread_join(t, &ret);
    return ret == (void *)1 ? 0 : 1;
}
