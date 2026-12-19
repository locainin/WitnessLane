// Merge corrections into the dominant channel of each RGB sample
// Release blue before requesting the peer to break red -> blue -> green -> red

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t pixel, uint32_t expected);

static pthread_mutex_t red = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t green = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t blue = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t mask = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t curve = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {0x204090, 0xa03020, 0x42c408};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&red));
            require_success(pthread_mutex_unlock(&red));
            break;
        case 1:
            require_success(pthread_mutex_lock(&green));
            require_success(pthread_mutex_unlock(&green));
            break;
        case 2:
            require_success(pthread_mutex_lock(&blue));
            require_success(pthread_mutex_unlock(&blue));
            break;
        default: abort();
    }
}

static void *process_red(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&red));
    require_success(pthread_mutex_lock(&mask));
    const uint32_t pixel = inputs[0];
    dispatch(pixel, 2);
    require_success(pthread_mutex_unlock(&mask));
    require_success(pthread_mutex_unlock(&red));
    return NULL;
}

static void *process_green(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&green));
    require_success(pthread_mutex_lock(&gamma));
    const uint32_t pixel = inputs[1];
    dispatch(pixel, 0);
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&green));
    return NULL;
}

static void *process_blue(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&blue));
    require_success(pthread_mutex_lock(&curve));
    const uint32_t pixel = inputs[2];
    require_success(pthread_mutex_unlock(&blue));
    dispatch(pixel, 1);
    require_success(pthread_mutex_unlock(&curve));
    return NULL;
}

int main(void) {
    pthread_t jobs[3];
    require_success(pthread_barrier_init(&ready, NULL, 3));
    require_success(pthread_create(&jobs[0], NULL, process_red, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_green, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_blue, NULL));
    for (int i = 0; i < 3; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&red));
    require_success(pthread_mutex_destroy(&green));
    require_success(pthread_mutex_destroy(&blue));
    require_success(pthread_mutex_destroy(&mask));
    require_success(pthread_mutex_destroy(&gamma));
    require_success(pthread_mutex_destroy(&curve));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn dominant_channel(pixel: u32) -> u32 {
    let rgb = [pixel >> 16, (pixel >> 8) & 255, pixel & 255];
    if rgb[0] >= rgb[1] && rgb[0] >= rgb[2] {
        0
    } else {
        1 + u32::from(rgb[2] > rgb[1])
    }
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(pixel: u32, expected: u32) {
    let peer = dominant_channel(pixel);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
