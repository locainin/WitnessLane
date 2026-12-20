//! Rust runs the two lock orders on one thread, releasing both locks between calls

unsafe extern "C" {
    fn left_first() -> i32;
    fn right_first();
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
    // SAFETY: each phase releases both locks before the next phase starts
    unsafe {
        assert_eq!(left_first(), 0);
        right_first();
        finish_orders();
    }
}

// C code
/*
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t right = PTHREAD_MUTEX_INITIALIZER;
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

int left_first(void) {
    require_success(pthread_mutex_lock(&left));
    route(0);
    return pthread_mutex_unlock(&left);
}

void right_first(void) {
    require_success(pthread_mutex_lock(&right));
    route(1);
    require_success(pthread_mutex_unlock(&right));
}

void finish_orders(void) {
    require_success(pthread_mutex_destroy(&left));
    require_success(pthread_mutex_destroy(&right));
}
*/
