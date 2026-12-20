//! The coordinator collects both delivery receipts before closing its batch

use core::ffi::c_int;
use std::thread;

unsafe extern "C" {
    fn start_batch();
    fn deliver(parcel: c_int) -> c_int;
    fn finish_batch();
}

fn main() {
    // SAFETY: the coordinator initializes the batch and both worker lanes before spawning
    unsafe { start_batch() };
    thread::scope(|scope| {
        // SAFETY: the two lane indices are valid and both threads join before teardown
        let express = scope.spawn(|| unsafe { deliver(0) });
        let standard = scope.spawn(|| unsafe { deliver(1) });
        let first = express.join().expect("express delivery failed");
        let second = standard.join().expect("standard delivery failed");
        assert_eq!(first + second, 30);
    });
    // SAFETY: only the coordinator owns the batch and no workers remain
    unsafe { finish_batch() };
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t batch;
static pthread_mutex_t lanes[2];

static void check(int code) {
    if (code != 0) abort();
}

void start_batch(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&batch, &attr));
    for (int i = 0; i < 2; ++i) check(pthread_mutex_init(&lanes[i], &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&batch));
}

int deliver(int parcel) {
    if (parcel < 0 || parcel >= 2) abort();
    check(pthread_mutex_lock(&lanes[parcel]));
    // Each worker releases only its own lane
    check(pthread_mutex_unlock(&lanes[parcel]));
    return (parcel + 1) * 10;
}

void finish_batch(void) {
    check(pthread_mutex_unlock(&batch));
    for (int i = 0; i < 2; ++i) check(pthread_mutex_destroy(&lanes[i]));
    check(pthread_mutex_destroy(&batch));
}
*/
