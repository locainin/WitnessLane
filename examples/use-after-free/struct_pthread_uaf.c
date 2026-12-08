#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

typedef struct { int *a; int *b; } Pair;

static void *worker(void *arg) {
    Pair *p = (Pair *)arg;
    *p->a = 10;
    free(p->b);
    return NULL;
}

int main(void) {
    Pair ctx;
    ctx.a = (int *)malloc(sizeof(int));
    ctx.b = (int *)malloc(sizeof(int));
    if (!ctx.a || !ctx.b) return 1;
    *ctx.a = 1;
    *ctx.b = 42;
    pthread_t t;
    pthread_create(&t, NULL, worker, &ctx);
    pthread_join(t, NULL);
    int v = *ctx.b;
    printf("v=%d a=%d\n", v, *ctx.a);
    free(ctx.a);
    return 0;
}
