// A C pthread and two scoped Rust workers share three Rust mutexes
// Each participant crosses the ownership barrier before its second request

#include <pthread.h>
#include <stdlib.h>

extern void run_pair(void);
extern void run_third(void);

static void *third_worker(void *unused) {
    (void)unused;
    run_third();
    return NULL;
}

int main(void) {
    pthread_t third;
    if (pthread_create(&third, NULL, third_worker, NULL) != 0) abort();
    run_pair();

    // The join is reachable only if the expected cycle failed to form
    if (pthread_join(third, NULL) != 0) abort();
    return EXIT_FAILURE;
}

// Rust code
/*
use std::sync::{Barrier, Mutex};
use std::thread;

// Static locks keep each member private to the Rust mutex operations
static ALPHA: Mutex<()> = Mutex::new(());
static BETA: Mutex<()> = Mutex::new(());
static GAMMA: Mutex<()> = Mutex::new(());
static FIRST_LOCKS_HELD: Barrier = Barrier::new(3);
static PAIR_READY: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn run_third() {
    // Wait until the Rust worker scope has initialized its lock tracking
    PAIR_READY.wait();
    let _gamma = GAMMA.lock().expect("gamma lock poisoned");
    FIRST_LOCKS_HELD.wait();
    let _alpha = ALPHA.lock().expect("alpha lock poisoned");
}

#[unsafe(no_mangle)]
pub extern "C" fn run_pair() {
    thread::scope(|scope| {
        PAIR_READY.wait();
        let first = scope.spawn(|| {
            let _alpha = ALPHA.lock().expect("alpha lock poisoned");
            FIRST_LOCKS_HELD.wait();
            let _beta = BETA.lock().expect("beta lock poisoned");
        });
        let second = scope.spawn(|| {
            let _beta = BETA.lock().expect("beta lock poisoned");
            FIRST_LOCKS_HELD.wait();
            let _gamma = GAMMA.lock().expect("gamma lock poisoned");
        });
        first.join().expect("first worker failed");
        second.join().expect("second worker failed");
    });
}
*/
