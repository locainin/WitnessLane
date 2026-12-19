// Reweigh parcels while their original shipping categories remain reserved
// Release crate before requesting the peer to break letter -> box -> packet -> crate -> letter
// Complete all equipment reservations before claiming the source slots

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t shipping_class(uint32_t grams);

static pthread_mutex_t letter = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t packet = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t box = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t crate = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t scale = PTHREAD_MUTEX_INITIALIZER;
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
            require_success(pthread_mutex_lock(&letter));
            require_success(pthread_mutex_unlock(&letter));
            break;
        case 1:
            require_success(pthread_mutex_lock(&packet));
            require_success(pthread_mutex_unlock(&packet));
            break;
        case 2:
            require_success(pthread_mutex_lock(&box));
            require_success(pthread_mutex_unlock(&box));
            break;
        case 3:
            require_success(pthread_mutex_lock(&crate));
            require_success(pthread_mutex_unlock(&crate));
            break;
        default: abort();
    }
}

static void *process_letter(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&letter));
    const uint32_t peer = shipping_class(1200);
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&letter));
    return NULL;
}

static void *process_packet(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&packet));
    const uint32_t peer = shipping_class(3050);
    rendezvous();
    if (peer != 3) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&packet));
    return NULL;
}

static void *process_box(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&box));
    const uint32_t peer = shipping_class(80);
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&box));
    return NULL;
}

static void *process_crate(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&scale));
    rendezvous();
    require_success(pthread_mutex_lock(&crate));
    const uint32_t peer = shipping_class(12);
    rendezvous();
    require_success(pthread_mutex_unlock(&crate));
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&scale));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_letter, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_packet, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_box, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_crate, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&letter));
    require_success(pthread_mutex_destroy(&packet));
    require_success(pthread_mutex_destroy(&box));
    require_success(pthread_mutex_destroy(&crate));
    require_success(pthread_mutex_destroy(&scale));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn shipping_class(grams: u32) -> u32 {
    let limits = [20, 250, 2000];
    limits.partition_point(|&limit| grams > limit) as u32
}
*/
