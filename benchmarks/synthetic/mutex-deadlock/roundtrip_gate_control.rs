//! A common outer lock serializes both orders through the callback

unsafe extern "C" {
    fn start_first() -> i32;
    fn run_order(phase: i32);
    fn join_first();
    fn finish_orders();
    fn nested(phase: i32);
}

/// # Safety
/// The worker holds the phase's outer mutex and all locks remain live
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(phase: i32) {
    // SAFETY: finish the nested request before the caller releases its guard
    unsafe { nested(phase) };
}

fn main() {
    // SAFETY: the gate serializes the C worker and the Rust caller in either order
    unsafe {
        assert_eq!(start_first(), 0);
        run_order(1);
        join_first();
        finish_orders();
    }
}

// C code
/*
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t right = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
extern void route(int phase);

static void require_success(int status) {
    if (status != 0) abort();
}

void nested(int phase) {
    switch (phase) {
    case 0:
        require_success(pthread_mutex_lock(&right));
        require_success(pthread_mutex_unlock(&right));
        return;
    case 1:
        require_success(pthread_mutex_lock(&left));
        require_success(pthread_mutex_unlock(&left));
        return;
    default:
        abort();
    }
}

static void outer(int phase) {
    switch (phase) {
    case 0:
        require_success(pthread_mutex_lock(&left));
        route(0);
        require_success(pthread_mutex_unlock(&left));
        return;
    case 1:
        require_success(pthread_mutex_lock(&right));
        route(1);
        require_success(pthread_mutex_unlock(&right));
        return;
    default:
        abort();
    }
}

void run_order(int phase) {
    require_success(pthread_mutex_lock(&gate));
    outer(phase);
    require_success(pthread_mutex_unlock(&gate));
}

static pthread_t first;

static void *first_order(void *unused) {
    (void)unused;
    run_order(0);
    return NULL;
}

int start_first(void) {
    return pthread_create(&first, NULL, first_order, NULL);
}

void join_first(void) {
    require_success(pthread_join(first, NULL));
}

void finish_orders(void) {
    require_success(pthread_mutex_destroy(&left));
    require_success(pthread_mutex_destroy(&right));
    require_success(pthread_mutex_destroy(&gate));
}
*/
