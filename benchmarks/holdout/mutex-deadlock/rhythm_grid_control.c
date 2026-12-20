// Match a note duration to the grid for its reduced denominator
// Dependency path through whole -> halves -> whole
// Dependency path through thirds -> quarters -> thirds
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t grid(uint32_t fraction);

static pthread_mutex_t whole = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t halves = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t thirds = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t quarters = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t fifths = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&whole)); break;
        case 1: require_success(pthread_mutex_lock(&halves)); break;
        case 2: require_success(pthread_mutex_lock(&thirds)); break;
        case 3: require_success(pthread_mutex_lock(&quarters)); break;
        case 4: require_success(pthread_mutex_lock(&fifths)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&whole)); break;
        case 1: require_success(pthread_mutex_unlock(&halves)); break;
        case 2: require_success(pthread_mutex_unlock(&thirds)); break;
        case 3: require_success(pthread_mutex_unlock(&quarters)); break;
        case 4: require_success(pthread_mutex_unlock(&fifths)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 0, 3, 2, 3};
static const uint32_t inputs[] = {0x0102, 0x0303, 0x0304, 0x0206, 0x0208};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Inspect the pair in global order before starting the update
    const uint32_t peer = grid(inputs[slot]);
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

    if (slot > peer) {
        release(slot);
        reserve(peer);
        reserve(slot);
        release(slot);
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
    require_success(pthread_mutex_destroy(&whole));
    require_success(pthread_mutex_destroy(&halves));
    require_success(pthread_mutex_destroy(&thirds));
    require_success(pthread_mutex_destroy(&quarters));
    require_success(pthread_mutex_destroy(&fifths));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn grid(fraction: u32) -> u32 {
    let beat = fraction & 255;
    assert_ne!(beat, 0);
    let (mut a, mut b) = (beat, fraction >> 8);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    beat / a - 1
}
*/
