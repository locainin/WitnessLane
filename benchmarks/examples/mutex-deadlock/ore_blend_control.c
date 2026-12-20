// Route blended samples by a weighted grade from two assays
// Release low before requesting the peer to break low -> high -> medium -> low
// Complete all equipment reservations before claiming the source slots

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t sample, uint32_t expected);

static pthread_mutex_t waste = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t low = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t medium = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t high = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t hopper = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t mill = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {0x0202, 0x0303, 0x0102, 0x0301};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 1:
            require_success(pthread_mutex_lock(&low));
            require_success(pthread_mutex_unlock(&low));
            break;
        case 2:
            require_success(pthread_mutex_lock(&medium));
            require_success(pthread_mutex_unlock(&medium));
            break;
        case 3:
            require_success(pthread_mutex_lock(&high));
            require_success(pthread_mutex_unlock(&high));
            break;
        default: abort();
    }
}

static void *process_waste(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&hopper));
    rendezvous();
    require_success(pthread_mutex_lock(&waste));
    const uint32_t sample = inputs[0];
    dispatch(sample, 2);
    require_success(pthread_mutex_unlock(&waste));
    require_success(pthread_mutex_unlock(&hopper));
    return NULL;
}

static void *process_low(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&low));
    const uint32_t sample = inputs[1];
    require_success(pthread_mutex_unlock(&low));
    dispatch(sample, 3);
    return NULL;
}

static void *process_medium(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&medium));
    const uint32_t sample = inputs[2];
    dispatch(sample, 1);
    require_success(pthread_mutex_unlock(&medium));
    return NULL;
}

static void *process_high(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&mill));
    rendezvous();
    require_success(pthread_mutex_lock(&high));
    const uint32_t sample = inputs[3];
    dispatch(sample, 2);
    require_success(pthread_mutex_unlock(&high));
    require_success(pthread_mutex_unlock(&mill));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_waste, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_low, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_medium, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_high, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&waste));
    require_success(pthread_mutex_destroy(&low));
    require_success(pthread_mutex_destroy(&medium));
    require_success(pthread_mutex_destroy(&high));
    require_success(pthread_mutex_destroy(&hopper));
    require_success(pthread_mutex_destroy(&mill));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn blend_grade(sample: u32) -> u32 {
    let primary = sample >> 8;
    let secondary = sample & 255;
    (2 * primary + secondary) / 3
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(sample: u32, expected: u32) {
    let peer = blend_grade(sample);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
