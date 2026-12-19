// Move group bookings to the smallest garage with enough free spaces
// Release tower before requesting the peer to break annex -> court -> lot -> deck -> tower -> annex

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t cars, uint32_t expected);

static pthread_mutex_t annex = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t court = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lot = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t deck = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t tower = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t tickets = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t ramp = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {3, 6, 8, 10, 2};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&annex));
            require_success(pthread_mutex_unlock(&annex));
            break;
        case 1:
            require_success(pthread_mutex_lock(&court));
            require_success(pthread_mutex_unlock(&court));
            break;
        case 2:
            require_success(pthread_mutex_lock(&lot));
            require_success(pthread_mutex_unlock(&lot));
            break;
        case 3:
            require_success(pthread_mutex_lock(&deck));
            require_success(pthread_mutex_unlock(&deck));
            break;
        case 4:
            require_success(pthread_mutex_lock(&tower));
            require_success(pthread_mutex_unlock(&tower));
            break;
        default: abort();
    }
}

static void *process_annex(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&annex));
    const uint32_t cars = inputs[0];
    dispatch(cars, 1);
    require_success(pthread_mutex_unlock(&annex));
    return NULL;
}

static void *process_court(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&court));
    const uint32_t cars = inputs[1];
    dispatch(cars, 2);
    require_success(pthread_mutex_unlock(&court));
    return NULL;
}

static void *process_lot(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&tickets));
    require_success(pthread_mutex_lock(&lot));
    const uint32_t cars = inputs[2];
    dispatch(cars, 3);
    require_success(pthread_mutex_unlock(&lot));
    require_success(pthread_mutex_unlock(&tickets));
    return NULL;
}

static void *process_deck(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&deck));
    const uint32_t cars = inputs[3];
    dispatch(cars, 4);
    require_success(pthread_mutex_unlock(&deck));
    return NULL;
}

static void *process_tower(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&tower));
    require_success(pthread_mutex_lock(&ramp));
    const uint32_t cars = inputs[4];
    require_success(pthread_mutex_unlock(&tower));
    dispatch(cars, 0);
    require_success(pthread_mutex_unlock(&ramp));
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    require_success(pthread_create(&jobs[0], NULL, process_annex, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_court, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_lot, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_deck, NULL));
    require_success(pthread_create(&jobs[4], NULL, process_tower, NULL));
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&annex));
    require_success(pthread_mutex_destroy(&court));
    require_success(pthread_mutex_destroy(&lot));
    require_success(pthread_mutex_destroy(&deck));
    require_success(pthread_mutex_destroy(&tower));
    require_success(pthread_mutex_destroy(&tickets));
    require_success(pthread_mutex_destroy(&ramp));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn garage(cars: u32) -> u32 {
    [2, 4, 7, 8, 12]
        .iter()
        .position(|&spaces| spaces >= cars)
        .expect("no garage fits") as u32
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(cars: u32, expected: u32) {
    let peer = garage(cars);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
