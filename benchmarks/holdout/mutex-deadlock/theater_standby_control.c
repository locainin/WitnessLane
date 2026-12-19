// Relay a list of open sections to the next usher and select its first opening
// Dependency path through pit -> circle -> stalls -> pit
// Dependency path through gallery -> balcony -> gallery
// Release circle and balcony before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t open_section(uint32_t sections);

static pthread_mutex_t pit = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t stalls = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t circle = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gallery = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t balcony = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;
static _Atomic uint32_t board[5];

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void reserve(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_lock(&pit)); break;
        case 1: require_success(pthread_mutex_lock(&stalls)); break;
        case 2: require_success(pthread_mutex_lock(&circle)); break;
        case 3: require_success(pthread_mutex_lock(&gallery)); break;
        case 4: require_success(pthread_mutex_lock(&balcony)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&pit)); break;
        case 1: require_success(pthread_mutex_unlock(&stalls)); break;
        case 2: require_success(pthread_mutex_unlock(&circle)); break;
        case 3: require_success(pthread_mutex_unlock(&gallery)); break;
        case 4: require_success(pthread_mutex_unlock(&balcony)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {2, 0, 1, 4, 3};
static const uint32_t publisher[] = {1, 2, 3, 4, 0};
static const uint32_t inputs[] = {24, 12, 17, 10, 16};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Publish one route per slot before consuming another worker’s route
    reserve(slot);
    atomic_store(&board[slot], open_section(inputs[slot]));
    rendezvous();
    const uint32_t owner = publisher[slot];
    const uint32_t peer = atomic_load(&board[owner]);
    if (peer != expected[slot]) abort();

    if (slot == 2 || slot == 4) {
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
    require_success(pthread_mutex_destroy(&pit));
    require_success(pthread_mutex_destroy(&stalls));
    require_success(pthread_mutex_destroy(&circle));
    require_success(pthread_mutex_destroy(&gallery));
    require_success(pthread_mutex_destroy(&balcony));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn open_section(sections: u32) -> u32 {
    assert_ne!(sections, 0);
    sections.trailing_zeros()
}
*/
