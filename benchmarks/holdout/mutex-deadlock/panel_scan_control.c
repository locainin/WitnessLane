// Read a serpentine panel address with the scan direction reversed on odd rows
// Dependency path through upper_left -> upper_right -> lower_left -> lower_right -> upper_left
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t scan_slot(uint32_t address);

static pthread_mutex_t upper_left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t upper_right = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lower_left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lower_right = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t red_buffer = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t blue_buffer = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t green_buffer = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t white_buffer = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&upper_left)); break;
        case 1: require_success(pthread_mutex_lock(&upper_right)); break;
        case 2: require_success(pthread_mutex_lock(&lower_left)); break;
        case 3: require_success(pthread_mutex_lock(&lower_right)); break;
        case 4: require_success(pthread_mutex_lock(&red_buffer)); break;
        case 5: require_success(pthread_mutex_lock(&blue_buffer)); break;
        case 6: require_success(pthread_mutex_lock(&green_buffer)); break;
        case 7: require_success(pthread_mutex_lock(&white_buffer)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&upper_left)); break;
        case 1: require_success(pthread_mutex_unlock(&upper_right)); break;
        case 2: require_success(pthread_mutex_unlock(&lower_left)); break;
        case 3: require_success(pthread_mutex_unlock(&lower_right)); break;
        case 4: require_success(pthread_mutex_unlock(&red_buffer)); break;
        case 5: require_success(pthread_mutex_unlock(&blue_buffer)); break;
        case 6: require_success(pthread_mutex_unlock(&green_buffer)); break;
        case 7: require_success(pthread_mutex_unlock(&white_buffer)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 2, 3, 0};
static const uint32_t inputs[] = {1, 3, 2, 0};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Keep the private work area reserved across the peer request
    const uint32_t area = slot + 4;
    reserve(area);
    rendezvous();
    reserve(slot);
    const uint32_t peer = scan_slot(inputs[slot]);
    if (peer != expected[slot]) abort();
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
    release(area);
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    uint32_t slots[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    for (uint32_t i = 0; i < 4; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&upper_left));
    require_success(pthread_mutex_destroy(&upper_right));
    require_success(pthread_mutex_destroy(&lower_left));
    require_success(pthread_mutex_destroy(&lower_right));
    require_success(pthread_mutex_destroy(&red_buffer));
    require_success(pthread_mutex_destroy(&blue_buffer));
    require_success(pthread_mutex_destroy(&green_buffer));
    require_success(pthread_mutex_destroy(&white_buffer));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn scan_slot(address: u32) -> u32 {
    let (row, column) = (address / 2, address % 2);
    2 * row + (column ^ (row & 1))
}
*/
