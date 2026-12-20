// Connect each audio source to the bus with the closest sample rate
// Release radio before requesting the peer to break radio -> studio -> radio
// Complete all equipment reservations before claiming the source slots

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t nearest_bus(uint32_t rate);

static pthread_mutex_t phone = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t radio = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t studio = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t monitor = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t archive = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t tape = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t mixer = PTHREAD_MUTEX_INITIALIZER;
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
            require_success(pthread_mutex_lock(&phone));
            require_success(pthread_mutex_unlock(&phone));
            break;
        case 1:
            require_success(pthread_mutex_lock(&radio));
            require_success(pthread_mutex_unlock(&radio));
            break;
        case 2:
            require_success(pthread_mutex_lock(&studio));
            require_success(pthread_mutex_unlock(&studio));
            break;
        default: abort();
    }
}

static void *process_phone(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&phone));
    require_success(pthread_mutex_lock(&mixer));
    const uint32_t peer = nearest_bus(47);
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&mixer));
    require_success(pthread_mutex_unlock(&phone));
    return NULL;
}

static void *process_radio(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&radio));
    const uint32_t peer = nearest_bus(48);
    rendezvous();
    require_success(pthread_mutex_unlock(&radio));
    if (peer != 2) abort();
    request_peer(peer);
    return NULL;
}

static void *process_studio(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&studio));
    const uint32_t peer = nearest_bus(43);
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&studio));
    return NULL;
}

static void *process_monitor(void *unused) {
    (void)unused;
    rendezvous();
    require_success(pthread_mutex_lock(&monitor));
    const uint32_t peer = nearest_bus(41);
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&monitor));
    return NULL;
}

static void *process_archive(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&tape));
    rendezvous();
    require_success(pthread_mutex_lock(&archive));
    const uint32_t peer = nearest_bus(8);
    rendezvous();
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&archive));
    require_success(pthread_mutex_unlock(&tape));
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    require_success(pthread_create(&jobs[0], NULL, process_phone, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_radio, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_studio, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_monitor, NULL));
    require_success(pthread_create(&jobs[4], NULL, process_archive, NULL));
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&phone));
    require_success(pthread_mutex_destroy(&radio));
    require_success(pthread_mutex_destroy(&studio));
    require_success(pthread_mutex_destroy(&monitor));
    require_success(pthread_mutex_destroy(&archive));
    require_success(pthread_mutex_destroy(&tape));
    require_success(pthread_mutex_destroy(&mixer));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn nearest_bus(rate: u32) -> u32 {
    let rates = [8_u32, 44, 48, 96, 192];
    let (bus, _) = rates
        .iter()
        .enumerate()
        .min_by_key(|(_, hz)| hz.abs_diff(rate))
        .unwrap();
    bus as u32
}
*/
