// Route composite pages to the color unit and text to the black unit
// Release black before requesting the peer to break black -> color -> black

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t print_unit(uint32_t inks);

static pthread_mutex_t black = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t color = PTHREAD_MUTEX_INITIALIZER;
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
            require_success(pthread_mutex_lock(&black));
            require_success(pthread_mutex_unlock(&black));
            break;
        case 1:
            require_success(pthread_mutex_lock(&color));
            require_success(pthread_mutex_unlock(&color));
            break;
        default: abort();
    }
}

static void *process_black(void *unused) {
    (void)unused;
    const uint32_t peer = print_unit(0x0340);
    require_success(pthread_mutex_lock(&black));
    rendezvous();
    require_success(pthread_mutex_unlock(&black));
    if (peer != 1) abort();
    request_peer(peer);
    return NULL;
}

static void *process_color(void *unused) {
    (void)unused;
    const uint32_t peer = print_unit(0x0005);
    require_success(pthread_mutex_lock(&color));
    rendezvous();
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&color));
    return NULL;
}

int main(void) {
    pthread_t jobs[2];
    require_success(pthread_barrier_init(&ready, NULL, 2));
    require_success(pthread_create(&jobs[0], NULL, process_black, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_color, NULL));
    for (int i = 0; i < 2; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&black));
    require_success(pthread_mutex_destroy(&color));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn print_unit(inks: u32) -> u32 {
    u32::from(inks & 0xfff0 != 0)
}
*/
