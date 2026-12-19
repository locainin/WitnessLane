// Sort returned letters using the first two digits of a five digit postal code
// Release coast before requesting the peer to break local -> coast -> rural -> urban -> local

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t district(uint32_t postal);

static pthread_mutex_t local = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t urban = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t rural = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t coast = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t export = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t postage = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t customs = PTHREAD_MUTEX_INITIALIZER;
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
            require_success(pthread_mutex_lock(&local));
            require_success(pthread_mutex_unlock(&local));
            break;
        case 1:
            require_success(pthread_mutex_lock(&urban));
            require_success(pthread_mutex_unlock(&urban));
            break;
        case 2:
            require_success(pthread_mutex_lock(&rural));
            require_success(pthread_mutex_unlock(&rural));
            break;
        case 3:
            require_success(pthread_mutex_lock(&coast));
            require_success(pthread_mutex_unlock(&coast));
            break;
        default: abort();
    }
}

static void *process_local(void *unused) {
    (void)unused;
    const uint32_t peer = district(70010);
    require_success(pthread_mutex_lock(&local));
    require_success(pthread_mutex_lock(&postage));
    rendezvous();
    if (peer != 3) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&postage));
    require_success(pthread_mutex_unlock(&local));
    return NULL;
}

static void *process_urban(void *unused) {
    (void)unused;
    const uint32_t peer = district(15263);
    require_success(pthread_mutex_lock(&urban));
    rendezvous();
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&urban));
    return NULL;
}

static void *process_rural(void *unused) {
    (void)unused;
    const uint32_t peer = district(30679);
    require_success(pthread_mutex_lock(&rural));
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&rural));
    return NULL;
}

static void *process_coast(void *unused) {
    (void)unused;
    const uint32_t peer = district(52413);
    require_success(pthread_mutex_lock(&coast));
    rendezvous();
    require_success(pthread_mutex_unlock(&coast));
    if (peer != 2) abort();
    request_peer(peer);
    return NULL;
}

static void *process_export(void *unused) {
    (void)unused;
    const uint32_t peer = district(81817);
    require_success(pthread_mutex_lock(&export));
    require_success(pthread_mutex_lock(&customs));
    rendezvous();
    if (peer != 3) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&customs));
    require_success(pthread_mutex_unlock(&export));
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    require_success(pthread_create(&jobs[0], NULL, process_local, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_urban, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_rural, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_coast, NULL));
    require_success(pthread_create(&jobs[4], NULL, process_export, NULL));
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&local));
    require_success(pthread_mutex_destroy(&urban));
    require_success(pthread_mutex_destroy(&rural));
    require_success(pthread_mutex_destroy(&coast));
    require_success(pthread_mutex_destroy(&export));
    require_success(pthread_mutex_destroy(&postage));
    require_success(pthread_mutex_destroy(&customs));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn district(postal: u32) -> u32 {
    match postal / 1000 {
        15 => 0,
        30 => 1,
        52 => 2,
        70 | 81 => 3,
        _ => 4,
    }
}
*/
