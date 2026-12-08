#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdlib.h>

typedef struct { int id; double score; } Record;
static pthread_barrier_t bar;

static void *worker(void *arg) {
    Record *r = (Record *)arg;
    pthread_barrier_wait(&bar);
    for (int i = 0; i < 32; ++i) r->score = (double)i * 1.5;
    return NULL;
}

int main(void) {
    Record *r = (Record *)malloc(sizeof(Record));
    r->id = 1;
    r->score = 0.0;
    pthread_barrier_init(&bar, NULL, 2);
    pthread_t t;
    pthread_create(&t, NULL, worker, r);
    pthread_barrier_wait(&bar);
    for (int i = 0; i < 32; ++i) r->score = (double)i * 2.5;
    pthread_join(t, NULL);
    free(r);
    return 0;
}
