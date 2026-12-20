// Preview the zoom range for each crop sensor before fitting its lens
// Dependency path through wide -> normal -> portrait -> telephoto -> macro -> wide
// Release portrait before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t lens_range(uint32_t setup);

static pthread_mutex_t wide = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t normal = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t portrait = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t telephoto = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t macro = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&wide)); break;
        case 1: require_success(pthread_mutex_lock(&normal)); break;
        case 2: require_success(pthread_mutex_lock(&portrait)); break;
        case 3: require_success(pthread_mutex_lock(&telephoto)); break;
        case 4: require_success(pthread_mutex_lock(&macro)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&wide)); break;
        case 1: require_success(pthread_mutex_unlock(&normal)); break;
        case 2: require_success(pthread_mutex_unlock(&portrait)); break;
        case 3: require_success(pthread_mutex_unlock(&telephoto)); break;
        case 4: require_success(pthread_mutex_unlock(&macro)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 2, 3, 4, 0};
static const uint32_t inputs[] = {0x1802, 0x3202, 0x6402, 0xc802, 0x1001};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Inspect the pair in global order before starting the update
    const uint32_t peer = lens_range(inputs[slot]);
    const uint32_t low = slot < peer ? slot : peer;
    const uint32_t high = slot < peer ? peer : slot;
    reserve(low);
    reserve(high);
    if (peer != expected[slot]) abort();
    release(high);
    release(low);
    rendezvous();
    reserve(slot);
    rendezvous();

    if (slot == 2) {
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
    require_success(pthread_mutex_destroy(&wide));
    require_success(pthread_mutex_destroy(&normal));
    require_success(pthread_mutex_destroy(&portrait));
    require_success(pthread_mutex_destroy(&telephoto));
    require_success(pthread_mutex_destroy(&macro));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn lens_range(setup: u32) -> u32 {
    let equivalent = (setup >> 8) * (setup & 255);
    match equivalent {
        0..=31 => 0,
        32..=63 => 1,
        64..=127 => 2,
        128..=255 => 3,
        _ => 4,
    }
}
*/
