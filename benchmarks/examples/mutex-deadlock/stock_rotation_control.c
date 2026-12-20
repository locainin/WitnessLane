// Use the oldest eligible lot first when moving stock between coolers
// Release surplus before requesting the peer to break dairy -> surplus -> dairy

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t available, uint32_t expected);

static pthread_mutex_t dairy = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t greens = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t fruit = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t surplus = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t thermostat = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {14, 13, 11, 7};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&dairy));
            require_success(pthread_mutex_unlock(&dairy));
            break;
        case 3:
            require_success(pthread_mutex_lock(&surplus));
            require_success(pthread_mutex_unlock(&surplus));
            break;
        default: abort();
    }
}

static void *process_dairy(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&dairy));
    const uint32_t available = inputs[0];
    dispatch(available, 3);
    require_success(pthread_mutex_unlock(&dairy));
    return NULL;
}

static void *process_greens(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&greens));
    const uint32_t available = inputs[1];
    dispatch(available, 3);
    require_success(pthread_mutex_unlock(&greens));
    return NULL;
}

static void *process_fruit(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&fruit));
    const uint32_t available = inputs[2];
    dispatch(available, 3);
    require_success(pthread_mutex_unlock(&fruit));
    return NULL;
}

static void *process_surplus(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&surplus));
    require_success(pthread_mutex_lock(&thermostat));
    const uint32_t available = inputs[3];
    require_success(pthread_mutex_unlock(&surplus));
    dispatch(available, 0);
    require_success(pthread_mutex_unlock(&thermostat));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_dairy, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_greens, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_fruit, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_surplus, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&dairy));
    require_success(pthread_mutex_destroy(&greens));
    require_success(pthread_mutex_destroy(&fruit));
    require_success(pthread_mutex_destroy(&surplus));
    require_success(pthread_mutex_destroy(&thermostat));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn oldest_lot(available: u32) -> u32 {
    let days_left = [2, 6, 3, 1];
    (0..4)
        .filter(|&lot| available & (1 << lot) != 0)
        .min_by_key(|&lot| days_left[lot as usize])
        .expect("no eligible lot")
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(available: u32, expected: u32) {
    let peer = oldest_lot(available);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
