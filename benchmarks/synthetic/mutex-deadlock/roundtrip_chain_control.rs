//! Both workers in the open chain join before the closing lock order runs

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
    // SAFETY: both workers finish before the last request closes the historical chain
    unsafe {
        assert_eq!(start_first(), 0);
        let second = std::thread::spawn(|| run_order(1));
        join_first();
        second.join().expect("second worker failed");
        run_order(2);
        finish_orders();
    }
}

// C code
/*
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t middle = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t right = PTHREAD_MUTEX_INITIALIZER;
extern void route(int phase);

static void require_success(int status) {
    if (status != 0) abort();
}

void nested(int phase) {
    switch (phase) {
    case 0:
        require_success(pthread_mutex_lock(&middle));
        require_success(pthread_mutex_unlock(&middle));
        return;
    case 1:
        require_success(pthread_mutex_lock(&right));
        require_success(pthread_mutex_unlock(&right));
        return;
    case 2:
        require_success(pthread_mutex_lock(&left));
        require_success(pthread_mutex_unlock(&left));
        return;
    default:
        abort();
    }
}

void run_order(int phase) {
    switch (phase) {
    case 0:
        require_success(pthread_mutex_lock(&left));
        route(0);
        require_success(pthread_mutex_unlock(&left));
        return;
    case 1:
        require_success(pthread_mutex_lock(&middle));
        route(1);
        require_success(pthread_mutex_unlock(&middle));
        return;
    case 2:
        require_success(pthread_mutex_lock(&right));
        route(2);
        require_success(pthread_mutex_unlock(&right));
        return;
    default:
        abort();
    }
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
    require_success(pthread_mutex_destroy(&middle));
    require_success(pthread_mutex_destroy(&right));
}
*/
