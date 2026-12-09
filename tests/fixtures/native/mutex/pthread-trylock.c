// Exercises busy and successful try-locks on a private pthread mutex
// Calls the same source site once while locked and once after release
// Leaves the lock in a valid state after both attempts

#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;

static int try_gate(void) {
    int result = pthread_mutex_trylock(&gate);
    if (result == 0 && pthread_mutex_unlock(&gate) != 0) abort();
    return result;
}

int main(void) {
    if (pthread_mutex_lock(&gate) != 0) return EXIT_FAILURE;
    int busy = try_gate();
    if (pthread_mutex_unlock(&gate) != 0) return EXIT_FAILURE;
    int acquired = try_gate();
    if (pthread_mutex_destroy(&gate) != 0) return EXIT_FAILURE;
    printf("try=%d,%d\n", busy, acquired);
    return busy == EBUSY && acquired == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
