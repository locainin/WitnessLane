#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

static int cmp_char(const void *a, const void *b) {
    return (*(const unsigned char *)a) - (*(const unsigned char *)b);
}

static void *worker(void *arg) {
    const char *src = (const char *)arg;
    char *copy = strdup(src);
    if (copy) {
        qsort(copy, strlen(copy), 1, cmp_char);
        free(copy);
    }
    return NULL;
}

int main(void) {
    pthread_t t1, t2;
    pthread_create(&t1, NULL, worker, (void *)"witnesslane");
    pthread_create(&t2, NULL, worker, (void *)"concurrency");
    pthread_join(t1, NULL);
    pthread_join(t2, NULL);
    return 0;
}
