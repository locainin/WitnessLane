#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    int a;
    int b;
    char buf[32];
} Disjoint;

static pthread_barrier_t bar;

static void *worker(void *arg) {
    Disjoint *d = (Disjoint *)arg;
    char src[8] = "BBBBBBB";
    pthread_barrier_wait(&bar);
    for (int i = 0; i < 16; ++i) {
        d->b = i;
        memcpy(d->buf + 16, src, 8);
    }
    return NULL;
}

int main(void) {
    Disjoint *d = (Disjoint *)calloc(1, sizeof(Disjoint));
    char src[8] = "AAAAAAA";
    pthread_barrier_init(&bar, NULL, 2);
    pthread_t t;
    pthread_create(&t, NULL, worker, d);
    pthread_barrier_wait(&bar);
    for (int i = 0; i < 16; ++i) {
        d->a = i;
        memcpy(d->buf, src, 8);
    }
    pthread_join(t, NULL);
    free(d);
    return 0;
}
