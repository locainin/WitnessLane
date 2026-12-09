#include <pthread.h>
#include <stdlib.h>

extern void rust_update(void);

static void *second_thread(void *unused) {
    (void)unused;
    rust_update();
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, second_thread, NULL) != 0) abort();
    rust_update();
    if (pthread_join(worker, NULL) != 0) abort();
    return 0;
}

/*
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Barrier;

static FIRST: AtomicU32 = AtomicU32::new(0);
static SECOND: AtomicU32 = AtomicU32::new(0);
static START: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn rust_update() {
    START.wait();
    FIRST.store(1, Ordering::SeqCst);
    SECOND.store(2, Ordering::SeqCst);
}
*/
