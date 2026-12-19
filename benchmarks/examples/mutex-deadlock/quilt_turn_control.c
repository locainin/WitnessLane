// Rotate a square of four quilt pieces clockwise while preserving seam allowances
// Release northwest before requesting the peer to break northwest -> northeast -> southeast -> southwest -> northwest
// Finish reading the previous assignments before reserving the new ones

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t position, uint32_t expected);

static pthread_mutex_t northwest = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t northeast = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t southeast = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t southwest = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {0, 1, 3, 2};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&northwest));
            require_success(pthread_mutex_unlock(&northwest));
            break;
        case 1:
            require_success(pthread_mutex_lock(&northeast));
            require_success(pthread_mutex_unlock(&northeast));
            break;
        case 2:
            require_success(pthread_mutex_lock(&southeast));
            require_success(pthread_mutex_unlock(&southeast));
            break;
        case 3:
            require_success(pthread_mutex_lock(&southwest));
            require_success(pthread_mutex_unlock(&southwest));
            break;
        default: abort();
    }
}

static void *process_northwest(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&southwest));
    const uint32_t position = inputs[0];
    require_success(pthread_mutex_unlock(&southwest));
    rendezvous();
    require_success(pthread_mutex_lock(&northwest));
    require_success(pthread_mutex_unlock(&northwest));
    dispatch(position, 1);
    return NULL;
}

static void *process_northeast(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&northwest));
    const uint32_t position = inputs[1];
    require_success(pthread_mutex_unlock(&northwest));
    rendezvous();
    require_success(pthread_mutex_lock(&northeast));
    dispatch(position, 2);
    require_success(pthread_mutex_unlock(&northeast));
    return NULL;
}

static void *process_southeast(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&northeast));
    const uint32_t position = inputs[2];
    require_success(pthread_mutex_unlock(&northeast));
    rendezvous();
    require_success(pthread_mutex_lock(&southeast));
    dispatch(position, 3);
    require_success(pthread_mutex_unlock(&southeast));
    return NULL;
}

static void *process_southwest(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&southeast));
    const uint32_t position = inputs[3];
    require_success(pthread_mutex_unlock(&southeast));
    rendezvous();
    require_success(pthread_mutex_lock(&southwest));
    dispatch(position, 0);
    require_success(pthread_mutex_unlock(&southwest));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_northwest, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_northeast, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_southeast, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_southwest, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&northwest));
    require_success(pthread_mutex_destroy(&northeast));
    require_success(pthread_mutex_destroy(&southeast));
    require_success(pthread_mutex_destroy(&southwest));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn rotated_corner(position: u32) -> u32 {
    let (row, col) = (position >> 1, position & 1);
    match col {
        0 => 1 - row,
        _ => 2 + row,
    }
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(position: u32, expected: u32) {
    let peer = rotated_corner(position);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
