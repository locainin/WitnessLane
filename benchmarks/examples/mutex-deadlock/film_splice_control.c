// Convert 24 fps edit points to a reel number on a 30 fps timeline
// Release credits before requesting the peer to break chase -> credits -> finale -> bridge -> chase
// Finish reading the previous assignments before reserving the new ones

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t frame, uint32_t expected);

static pthread_mutex_t opening = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t chase = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t bridge = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t finale = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t credits = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t projector = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t splicer = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {180, 350, 90, 213, 302};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 1:
            require_success(pthread_mutex_lock(&chase));
            require_success(pthread_mutex_unlock(&chase));
            break;
        case 2:
            require_success(pthread_mutex_lock(&bridge));
            require_success(pthread_mutex_unlock(&bridge));
            break;
        case 3:
            require_success(pthread_mutex_lock(&finale));
            require_success(pthread_mutex_unlock(&finale));
            break;
        case 4:
            require_success(pthread_mutex_lock(&credits));
            require_success(pthread_mutex_unlock(&credits));
            break;
        default: abort();
    }
}

static void *process_opening(void *unused) {
    (void)unused;
    const uint32_t frame = inputs[0];
    rendezvous();
    require_success(pthread_mutex_lock(&projector));
    require_success(pthread_mutex_lock(&opening));
    dispatch(frame, 2);
    require_success(pthread_mutex_unlock(&opening));
    require_success(pthread_mutex_unlock(&projector));
    return NULL;
}

static void *process_chase(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&credits));
    const uint32_t frame = inputs[1];
    require_success(pthread_mutex_unlock(&credits));
    rendezvous();
    require_success(pthread_mutex_lock(&chase));
    dispatch(frame, 4);
    require_success(pthread_mutex_unlock(&chase));
    return NULL;
}

static void *process_bridge(void *unused) {
    (void)unused;
    const uint32_t frame = inputs[2];
    rendezvous();
    require_success(pthread_mutex_lock(&bridge));
    require_success(pthread_mutex_lock(&splicer));
    dispatch(frame, 1);
    require_success(pthread_mutex_unlock(&splicer));
    require_success(pthread_mutex_unlock(&bridge));
    return NULL;
}

static void *process_finale(void *unused) {
    (void)unused;
    const uint32_t frame = inputs[3];
    rendezvous();
    require_success(pthread_mutex_lock(&finale));
    dispatch(frame, 2);
    require_success(pthread_mutex_unlock(&finale));
    return NULL;
}

static void *process_credits(void *unused) {
    (void)unused;
    const uint32_t frame = inputs[4];
    rendezvous();
    require_success(pthread_mutex_lock(&credits));
    require_success(pthread_mutex_unlock(&credits));
    dispatch(frame, 3);
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    require_success(pthread_create(&jobs[0], NULL, process_opening, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_chase, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_bridge, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_finale, NULL));
    require_success(pthread_create(&jobs[4], NULL, process_credits, NULL));
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&opening));
    require_success(pthread_mutex_destroy(&chase));
    require_success(pthread_mutex_destroy(&bridge));
    require_success(pthread_mutex_destroy(&finale));
    require_success(pthread_mutex_destroy(&credits));
    require_success(pthread_mutex_destroy(&projector));
    require_success(pthread_mutex_destroy(&splicer));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn output_reel(frame: u32) -> u32 {
    let output = (u64::from(frame) * 30 + 12) / 24;
    (output / 100) as u32
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(frame: u32, expected: u32) {
    let peer = output_reel(frame);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
