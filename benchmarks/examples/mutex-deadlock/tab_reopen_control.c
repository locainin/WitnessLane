// Reopen pinned tabs in the most recently active eligible pane
// Release notes before requesting the peer to break code -> notes -> code
// Finish reading the previous assignments before reserving the new ones

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dispatch(uint32_t pinned, uint32_t expected);

static pthread_mutex_t code = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t preview = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t notes = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t outline = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {6, 12, 9, 1};

void request_peer(uint32_t peer) {
    // All callbacks must arrive before any can take a peer lock
    rendezvous();
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&code));
            require_success(pthread_mutex_unlock(&code));
            break;
        case 2:
            require_success(pthread_mutex_lock(&notes));
            require_success(pthread_mutex_unlock(&notes));
            break;
        default: abort();
    }
}

static void *process_code(void *unused) {
    (void)unused;
    const uint32_t pinned = inputs[0];
    rendezvous();
    require_success(pthread_mutex_lock(&code));
    dispatch(pinned, 2);
    require_success(pthread_mutex_unlock(&code));
    return NULL;
}

static void *process_preview(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&code));
    const uint32_t pinned = inputs[1];
    require_success(pthread_mutex_unlock(&code));
    rendezvous();
    require_success(pthread_mutex_lock(&preview));
    dispatch(pinned, 2);
    require_success(pthread_mutex_unlock(&preview));
    return NULL;
}

static void *process_notes(void *unused) {
    (void)unused;
    const uint32_t pinned = inputs[2];
    rendezvous();
    require_success(pthread_mutex_lock(&notes));
    require_success(pthread_mutex_unlock(&notes));
    dispatch(pinned, 0);
    return NULL;
}

static void *process_outline(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&notes));
    const uint32_t pinned = inputs[3];
    require_success(pthread_mutex_unlock(&notes));
    rendezvous();
    require_success(pthread_mutex_lock(&outline));
    dispatch(pinned, 0);
    require_success(pthread_mutex_unlock(&outline));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_code, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_preview, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_notes, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_outline, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&code));
    require_success(pthread_mutex_destroy(&preview));
    require_success(pthread_mutex_destroy(&notes));
    require_success(pthread_mutex_destroy(&outline));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn request_peer(peer: u32);
}

fn recent_pane(pinned: u32) -> u32 {
    [2, 0, 3, 1]
        .into_iter()
        .find(|pane| pinned & (1 << pane) != 0)
        .expect("missing pinned pane")
}

/// # Safety
/// The C workers must keep the mutexes live throughout dispatch
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispatch(pinned: u32, expected: u32) {
    let peer = recent_pane(pinned);
    assert_eq!(peer, expected);
    // SAFETY: all reservations remain initialized until the last join
    unsafe { request_peer(peer) };
}
*/
