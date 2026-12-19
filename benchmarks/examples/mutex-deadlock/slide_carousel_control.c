// Advance each slide to the next occupied station, skipping the empty fourth slot
// Release view before requesting the peer to break load -> view -> eject -> load

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t slot, uint32_t expected);

static pthread_mutex_t load = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t view = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t eject = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {0, 1, 2};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&load));
            require_success(pthread_mutex_unlock(&load));
            break;
        case 1:
            require_success(pthread_mutex_lock(&view));
            require_success(pthread_mutex_unlock(&view));
            break;
        case 2:
            require_success(pthread_mutex_lock(&eject));
            require_success(pthread_mutex_unlock(&eject));
            break;
        default: abort();
    }
}

static void *process_load(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&load));
    const uint32_t slot = inputs[0];
    dispatch(slot, 1);
    require_success(pthread_mutex_unlock(&load));
    return NULL;
}

static void *process_view(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&view));
    const uint32_t slot = inputs[1];
    require_success(pthread_mutex_unlock(&view));
    dispatch(slot, 2);
    return NULL;
}

static void *process_eject(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&eject));
    const uint32_t slot = inputs[2];
    dispatch(slot, 0);
    require_success(pthread_mutex_unlock(&eject));
    return NULL;
}

int main(void) {
    pthread_t jobs[3];
    require_success(pthread_barrier_init(&ready, NULL, 3));
    require_success(pthread_create(&jobs[0], NULL, process_load, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_view, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_eject, NULL));
    for (int i = 0; i < 3; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&load));
    require_success(pthread_mutex_destroy(&view));
    require_success(pthread_mutex_destroy(&eject));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn next_station(slot: u32) -> u32 {
    let occupied = 0x7;
    let mut next = (slot + 1) % 4;
    while occupied & (1 << next) == 0 {
        next = (next + 1) % 4;
    }
    next
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(slot: u32, expected: u32) {
    let peer = next_station(slot);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
