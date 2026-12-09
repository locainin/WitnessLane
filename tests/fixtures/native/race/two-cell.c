#include <pthread.h>
#include <stdlib.h>

extern void rust_race(void);

static void *second_thread(void *unused) {
    (void)unused;
    rust_race();
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, second_thread, NULL) != 0) abort();
    rust_race();
    if (pthread_join(worker, NULL) != 0) abort();
    return 0;
}

/*
use std::cell::UnsafeCell;
use std::sync::Barrier;

struct Shared(UnsafeCell<u32>);
unsafe impl Sync for Shared {}

static FIRST: Shared = Shared(UnsafeCell::new(0));
static SECOND: Shared = Shared(UnsafeCell::new(0));
static START: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn rust_race() {
    START.wait();
    unsafe {
        FIRST.0.get().write_volatile(1);
        SECOND.0.get().write_volatile(2);
    }
}
*/
