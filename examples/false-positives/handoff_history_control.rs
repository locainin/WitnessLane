//! Calls a completed C handoff followed by reversed historical lock orders
//! Keeps all three lock addresses private to direct C pthread operations
//! Joins the earlier workers before beginning the later acquisition interval

unsafe extern "C" {
    safe fn lb_handoff_history() -> i32;
}

fn main() {
    // The foreign call returns after all three workers have finished
    let status = lb_handoff_history();
    assert_eq!(status, 0, "handoff control failed: {status}");
    println!("handoff history completed");
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

// All three workers reuse these private locks in bounded intervals
static pthread_mutex_t alpha = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t beta = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t first_owner_ready;
static pthread_barrier_t follower_attempted;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(pthread_barrier_t *barrier) {
    int status = pthread_barrier_wait(barrier);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *first_owner(void *unused) {
    (void)unused;
    // Keep alpha held until the follower has made a nonblocking attempt
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_lock(&beta));
    rendezvous(&first_owner_ready);
    rendezvous(&follower_attempted);
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&alpha));
    return NULL;
}

static void *follower(void *unused) {
    (void)unused;
    // The first owner cannot release alpha before this trylock returns
    rendezvous(&first_owner_ready);
    if (pthread_mutex_trylock(&alpha) != EBUSY) abort();
    rendezvous(&follower_attempted);
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&alpha));
    return NULL;
}

static void *reverse_history(void *unused) {
    (void)unused;
    // The earlier alpha-first intervals have already ended
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_lock(&beta));
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_unlock(&alpha));
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&gamma));
    return NULL;
}

int lb_handoff_history(void) {
    pthread_t owner;
    pthread_t next;
    pthread_t reverse;
    require_success(pthread_barrier_init(&first_owner_ready, NULL, 2));
    require_success(pthread_barrier_init(&follower_attempted, NULL, 2));
    require_success(pthread_create(&owner, NULL, first_owner, NULL));
    require_success(pthread_create(&next, NULL, follower, NULL));

    // Joining both workers rules out overlap with the reverse interval
    require_success(pthread_join(owner, NULL));
    require_success(pthread_join(next, NULL));
    require_success(pthread_create(&reverse, NULL, reverse_history, NULL));
    require_success(pthread_join(reverse, NULL));
    require_success(pthread_barrier_destroy(&first_owner_ready));
    require_success(pthread_barrier_destroy(&follower_attempted));
    require_success(pthread_mutex_destroy(&alpha));
    require_success(pthread_mutex_destroy(&beta));
    require_success(pthread_mutex_destroy(&gamma));
    return 0;
}
*/
