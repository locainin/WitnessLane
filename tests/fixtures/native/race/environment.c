// Exercise a static object while main reads an environment option
// An optional join orders the two worker operations
// Standard library calls bracket the recorded work

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

static uint32_t shared;

static void *write_shared(void *unused) {
    (void)unused;
    shared = UINT32_C(7);
    return NULL;
}

static void *read_shared(void *unused) {
    (void)unused;
    if (shared == UINT32_C(19)) abort();
    return NULL;
}

int main(void) {
    const char *option = getenv("WL_ORDERED");
    int ordered = option && option[0] == '1' && option[1] == '\0';
    pthread_t first;
    pthread_t second;
    if (pthread_create(&first, NULL, write_shared, NULL)) abort();
    if (ordered && pthread_join(first, NULL)) abort();
    if (pthread_create(&second, NULL, read_shared, NULL)) abort();
    if (!ordered && pthread_join(first, NULL)) abort();
    if (pthread_join(second, NULL)) abort();
    puts("done");
    return 0;
}
