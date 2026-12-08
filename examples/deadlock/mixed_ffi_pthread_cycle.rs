use std::sync::Barrier;
use std::thread;

static BAR: Barrier = Barrier::new(2);

unsafe extern "C" {
    fn ffi_lock(which: i32);
    fn ffi_unlock(which: i32);
}

fn main() {
    let h = thread::spawn(|| {
        unsafe { ffi_lock(2); }
        BAR.wait();
        unsafe { ffi_lock(1); }
        unsafe { ffi_unlock(1); ffi_unlock(2); }
    });
    unsafe { ffi_lock(1); }
    BAR.wait();
    unsafe { ffi_lock(2); }
    unsafe { ffi_unlock(2); ffi_unlock(1); }
    h.join().unwrap();
}

// C code
/*
#include <pthread.h>

static pthread_mutex_t m1 = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t m2 = PTHREAD_MUTEX_INITIALIZER;

void ffi_lock(int which) {
    pthread_mutex_lock(which == 1 ? &m1 : &m2);
}

void ffi_unlock(int which) {
    pthread_mutex_unlock(which == 1 ? &m1 : &m2);
}
*/
