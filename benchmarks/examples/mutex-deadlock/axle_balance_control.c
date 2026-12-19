// Check paired wheels against their partners on the same axle
// Release front_right and rear_left before requesting the peer to break front_left -> front_right -> front_left and rear_left -> rear_right -> rear_left

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t partner_wheel(uint32_t tag);

static pthread_mutex_t front_left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t front_right = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t rear_left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t rear_right = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t front_gauge = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t rear_gauge = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void request_peer(uint32_t peer) {
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&front_left));
            require_success(pthread_mutex_unlock(&front_left));
            break;
        case 1:
            require_success(pthread_mutex_lock(&front_right));
            require_success(pthread_mutex_unlock(&front_right));
            break;
        case 2:
            require_success(pthread_mutex_lock(&rear_left));
            require_success(pthread_mutex_unlock(&rear_left));
            break;
        case 3:
            require_success(pthread_mutex_lock(&rear_right));
            require_success(pthread_mutex_unlock(&rear_right));
            break;
        default: abort();
    }
}

static void *process_front_left(void *unused) {
    (void)unused;
    const uint32_t peer = partner_wheel(10);
    require_success(pthread_mutex_lock(&front_gauge));
    require_success(pthread_mutex_lock(&front_left));
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&front_left));
    require_success(pthread_mutex_unlock(&front_gauge));
    return NULL;
}

static void *process_front_right(void *unused) {
    (void)unused;
    const uint32_t peer = partner_wheel(11);
    require_success(pthread_mutex_lock(&front_right));
    rendezvous();
    require_success(pthread_mutex_unlock(&front_right));
    if (peer != 0) abort();
    request_peer(peer);
    return NULL;
}

static void *process_rear_left(void *unused) {
    (void)unused;
    const uint32_t peer = partner_wheel(20);
    require_success(pthread_mutex_lock(&rear_gauge));
    require_success(pthread_mutex_lock(&rear_left));
    rendezvous();
    require_success(pthread_mutex_unlock(&rear_left));
    if (peer != 3) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&rear_gauge));
    return NULL;
}

static void *process_rear_right(void *unused) {
    (void)unused;
    const uint32_t peer = partner_wheel(21);
    require_success(pthread_mutex_lock(&rear_right));
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&rear_right));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_front_left, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_front_right, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_rear_left, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_rear_right, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&front_left));
    require_success(pthread_mutex_destroy(&front_right));
    require_success(pthread_mutex_destroy(&rear_left));
    require_success(pthread_mutex_destroy(&rear_right));
    require_success(pthread_mutex_destroy(&front_gauge));
    require_success(pthread_mutex_destroy(&rear_gauge));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn partner_wheel(tag: u32) -> u32 {
    let (axle, side) = (tag / 10, tag % 10);
    assert!((1..=2).contains(&axle) && side < 2);
    2 * (axle - 1) + (1 - side)
}
*/
