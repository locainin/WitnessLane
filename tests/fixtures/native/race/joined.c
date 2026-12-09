// Runs two workers against one static object with an intervening join
// Supplies a native ordering control without requiring a sanitizer
// Each worker reaches the same real scalar read and write

#include <pthread.h>
#include <stddef.h>

static unsigned total;

static void *step(void *unused) {
    (void)unused;
    total += 1;
    return NULL;
}

int main(void) {
    pthread_t worker;
    for (unsigned round = 0; round < 2; ++round) {
        if (pthread_create(&worker, NULL, step, NULL) != 0) return 1;
        if (pthread_join(worker, NULL) != 0) return 2;
    }
    return total == 2 ? 0 : 3;
}
