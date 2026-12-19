// Replace provisional platform bookings using line and direction from the timetable
// Dependency path through a_in -> b_in -> c_in -> a_in
// Dependency path through a_out -> b_out -> c_out -> a_out
// Release b_in and c_out before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t platform(uint32_t service);

static pthread_mutex_t a_in = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t b_in = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t c_in = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t a_out = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t b_out = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t c_out = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&a_in)); break;
        case 1: require_success(pthread_mutex_lock(&b_in)); break;
        case 2: require_success(pthread_mutex_lock(&c_in)); break;
        case 3: require_success(pthread_mutex_lock(&a_out)); break;
        case 4: require_success(pthread_mutex_lock(&b_out)); break;
        case 5: require_success(pthread_mutex_lock(&c_out)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&a_in)); break;
        case 1: require_success(pthread_mutex_unlock(&b_in)); break;
        case 2: require_success(pthread_mutex_unlock(&c_in)); break;
        case 3: require_success(pthread_mutex_unlock(&a_out)); break;
        case 4: require_success(pthread_mutex_unlock(&b_out)); break;
        case 5: require_success(pthread_mutex_unlock(&c_out)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 2, 0, 4, 5, 3};
static const uint32_t original[] = {10, 20, 30, 11, 21, 31};
static const uint32_t inputs[] = {20, 30, 10, 21, 31, 11};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Cancel the initial destination before applying the revised request
    const uint32_t old = platform(original[slot]);
    reserve(old);
    const uint32_t revision = inputs[slot];
    release(old);
    rendezvous();
    reserve(slot);
    const uint32_t peer = platform(revision);
    if (old == peer) abort();
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot == 1 || slot == 5) {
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
    pthread_t jobs[6];
    uint32_t slots[6];
    require_success(pthread_barrier_init(&ready, NULL, 6));
    for (uint32_t i = 0; i < 6; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 6; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&a_in));
    require_success(pthread_mutex_destroy(&b_in));
    require_success(pthread_mutex_destroy(&c_in));
    require_success(pthread_mutex_destroy(&a_out));
    require_success(pthread_mutex_destroy(&b_out));
    require_success(pthread_mutex_destroy(&c_out));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn platform(service: u32) -> u32 {
    let (line, outward) = (service / 10, service % 10);
    assert!((1..=3).contains(&line) && outward <= 1);
    line - 1 + 3 * outward
}
*/
