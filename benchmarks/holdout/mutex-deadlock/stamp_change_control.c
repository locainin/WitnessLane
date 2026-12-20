// Hand letters to the counter that can fit the required number of stamps
// Dependency path through single -> pair -> single
// Release pair before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t counter(uint32_t cents);

static pthread_mutex_t single = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t pair = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t strip = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t block = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t sheet = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void reserve(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_lock(&single)); break;
        case 1: require_success(pthread_mutex_lock(&pair)); break;
        case 2: require_success(pthread_mutex_lock(&strip)); break;
        case 3: require_success(pthread_mutex_lock(&block)); break;
        case 4: require_success(pthread_mutex_lock(&sheet)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&single)); break;
        case 1: require_success(pthread_mutex_unlock(&pair)); break;
        case 2: require_success(pthread_mutex_unlock(&strip)); break;
        case 3: require_success(pthread_mutex_unlock(&block)); break;
        case 4: require_success(pthread_mutex_unlock(&sheet)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 0, 1, 2, 3};
static const uint32_t previous[] = {1, 0, 3, 4, 2};
static const uint32_t inputs[] = {11, 5, 15, 16, 17};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Start with the previous assignments and transfer ownership as a group
    const uint32_t old = previous[slot];
    reserve(old);
    const uint32_t peer = counter(inputs[slot]);
    rendezvous();
    release(old);
    reserve(slot);
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot == 1) {
        release(slot);
        reserve(peer);
        release(peer);
    } else {
        reserve(peer);
        release(peer);
        release(slot);
    }
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    uint32_t slots[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    for (uint32_t i = 0; i < 5; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&single));
    require_success(pthread_mutex_destroy(&pair));
    require_success(pthread_mutex_destroy(&strip));
    require_success(pthread_mutex_destroy(&block));
    require_success(pthread_mutex_destroy(&sheet));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn counter(cents: u32) -> u32 {
    let mut amount = cents;
    let mut count = 0;
    for value in [10, 5, 1] {
        count += amount / value;
        amount %= value;
    }
    assert!((1..=5).contains(&count));
    count - 1
}
*/
