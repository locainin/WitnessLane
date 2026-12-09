// C waits for a Rust worker to stop while holding the worker's needed lock.
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_join_worker(void (*finish)(void));
static pthread_mutex_t state = PTHREAD_MUTEX_INITIALIZER;
static void checked(int status) { if (status != 0) abort(); }
static void finish(void) {
    fputs("Rust worker needs C's state lock before it can stop\n", stderr);
    checked(pthread_mutex_lock(&state));
    checked(pthread_mutex_unlock(&state));
}
int main(void) {
    checked(pthread_mutex_lock(&state));
    mx_join_worker(finish);
    checked(pthread_mutex_unlock(&state));
}

/* RUST
use std::thread;
/// Joins a worker whose C callback needs the caller's still-held lock.
/// # Panics
/// Aborts if creating the worker fails or the scoped worker panics.
// ABI: C's callback has the declared ABI and its state outlives the join.
#[unsafe(no_mangle)]
pub extern "C" fn mx_join_worker(finish: extern "C" fn()) {
    thread::scope(|scope| {
        scope.spawn(move || finish());
    });
}
END RUST */
