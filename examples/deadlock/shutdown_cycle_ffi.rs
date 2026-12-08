// Demonstrates a shutdown join while holding a needed lock
// The C worker calls back into Rust before it can finish
// The recorded join and lock context explain the stalled run

//! Rust joins a C worker while holding the lock that worker needs to exit.
use std::sync::Mutex;
static STATE: Mutex<()> = Mutex::new(());
// ABI: C keeps its thread arguments alive until join and calls a valid callback.
unsafe extern "C" {
    safe fn mx_join_worker(finish: extern "C" fn());
}
extern "C" fn finish() {
    eprintln!("C worker needs Rust's STATE lock before it can stop");
    let _guard = STATE.lock().expect("state lock poisoned");
}
fn main() {
    let guard = STATE.lock().expect("state lock poisoned");
    mx_join_worker(finish);
    drop(guard);
}

/* C
#include <pthread.h>
#include <stdlib.h>
struct Job { void (*finish)(void); };
// POSIX requires void *(*)(void *); keep the pointee const inside the callback.
// cppcheck-suppress constParameterCallback
static void *worker(void *argument) {
    const struct Job *job = argument;
    job->finish();
    return NULL;
}
void mx_join_worker(void (*finish)(void)) {
    struct Job job = {finish};
    pthread_t thread;
    if (pthread_create(&thread, NULL, worker, &job) != 0) abort();
    if (pthread_join(thread, NULL) != 0) abort();
}
END C */
