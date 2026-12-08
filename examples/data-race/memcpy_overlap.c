#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

static pthread_barrier_t bar;

static void *worker(void *arg) {
    char *buf = (char *)arg;
    char src[16] = "BBBBBBBBBBBBBBB";
    pthread_barrier_wait(&bar);
    for (int i = 0; i < 16; ++i) memcpy(buf + 8, src, 16);
    return NULL;
}

int main(void) {
    char *buf = (char *)calloc(32, 1);
    char src[16] = "AAAAAAAAAAAAAAA";
    pthread_barrier_init(&bar, NULL, 2);
    pthread_t t;
    pthread_create(&t, NULL, worker, buf);
    pthread_barrier_wait(&bar);
    for (int i = 0; i < 16; ++i) memcpy(buf, src, 16);
    pthread_join(t, NULL);
    free(buf);
    return 0;
}
