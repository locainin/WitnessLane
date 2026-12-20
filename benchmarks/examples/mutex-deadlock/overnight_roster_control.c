// Assign the next shift after a two hour delay, including midnight rollover
// Release night before requesting the peer to break night -> morning -> night
// Finish reading the previous assignments before reserving the new ones

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t delayed_shift(uint32_t hour);

static pthread_mutex_t night = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t morning = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t evening = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {7, 23, 22};

static void request_peer(uint32_t peer) {
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&night));
            require_success(pthread_mutex_unlock(&night));
            break;
        case 1:
            require_success(pthread_mutex_lock(&morning));
            require_success(pthread_mutex_unlock(&morning));
            break;
        default: abort();
    }
}

static void *process_night(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&morning));
    const uint32_t hour = inputs[0];
    require_success(pthread_mutex_unlock(&morning));
    rendezvous();
    const uint32_t peer = delayed_shift(hour);
    require_success(pthread_mutex_lock(&night));
    rendezvous();
    require_success(pthread_mutex_unlock(&night));
    if (peer != 1) abort();
    request_peer(peer);
    return NULL;
}

static void *process_morning(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&night));
    const uint32_t hour = inputs[1];
    require_success(pthread_mutex_unlock(&night));
    rendezvous();
    const uint32_t peer = delayed_shift(hour);
    require_success(pthread_mutex_lock(&morning));
    rendezvous();
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&morning));
    return NULL;
}

static void *process_evening(void *unused) {
    (void)unused;
    const uint32_t hour = inputs[2];
    rendezvous();
    const uint32_t peer = delayed_shift(hour);
    require_success(pthread_mutex_lock(&evening));
    rendezvous();
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&evening));
    return NULL;
}

int main(void) {
    pthread_t jobs[3];
    require_success(pthread_barrier_init(&ready, NULL, 3));
    require_success(pthread_create(&jobs[0], NULL, process_night, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_morning, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_evening, NULL));
    for (int i = 0; i < 3; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&night));
    require_success(pthread_mutex_destroy(&morning));
    require_success(pthread_mutex_destroy(&evening));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn delayed_shift(hour: u32) -> u32 {
    (hour % 24 + 2) % 24 / 8
}
*/
