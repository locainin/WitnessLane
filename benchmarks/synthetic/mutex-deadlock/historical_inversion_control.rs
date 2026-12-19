//! A Rust join separates two opposite C lock orders on different threads

use std::thread;

unsafe extern "C" {
    fn forward_order() -> i32;
    fn reverse_order();
    fn finish_orders();
}

fn main() {
    // SAFETY: the worker releases both locks before the main thread uses them
    let forward = thread::spawn(|| unsafe { forward_order() });
    assert_eq!(forward.join().expect("forward order failed"), 0);
    unsafe {
        reverse_order();
        finish_orders();
    }
}

// C code
/*
#include <pthread.h>
#include <stdlib.h>

// Both intervals reuse these private locks without overlapping in time
static pthread_mutex_t dawn = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t dusk = PTHREAD_MUTEX_INITIALIZER;

static void require_success(int status) {
    if (status != 0) abort();
}

int forward_order(void) {
    // This completed interval records dawn before dusk
    require_success(pthread_mutex_lock(&dawn));
    require_success(pthread_mutex_lock(&dusk));
    require_success(pthread_mutex_unlock(&dusk));
    return pthread_mutex_unlock(&dawn);
}

void reverse_order(void) {
    // This later interval records dusk before dawn
    require_success(pthread_mutex_lock(&dusk));
    require_success(pthread_mutex_lock(&dawn));
    require_success(pthread_mutex_unlock(&dawn));
    require_success(pthread_mutex_unlock(&dusk));
}

void finish_orders(void) {
    require_success(pthread_mutex_destroy(&dusk));
    require_success(pthread_mutex_destroy(&dawn));
}
*/
