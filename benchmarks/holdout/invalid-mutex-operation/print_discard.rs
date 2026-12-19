//! A cancellation request tries to release a printer owned by the worker

use core::ffi::c_int;

use std::sync::{Barrier, LazyLock};

static BOTH: LazyLock<Barrier> = LazyLock::new(|| Barrier::new(2));

#[unsafe(no_mangle)]
pub extern "C" fn rendezvous() {
    BOTH.wait();
}

#[unsafe(no_mangle)]
pub extern "C" fn discard_pages(pages: c_int) -> c_int {
    // The first sheet has already entered the paper path
    pages.clamp(0, 1)
}

unsafe extern "C" {
    fn begin_session();
    fn print_job(pages: c_int) -> c_int;
    fn cancel_job();
    fn end_session();
}

fn main() {
    // SAFETY: exactly two participants synchronize the request and join before teardown
    unsafe {
        begin_session();
        std::thread::scope(|scope| {
            let printer = scope.spawn(|| print_job(24));
            cancel_job();
            let printed = printer.join().expect("printer failed");
            assert_eq!(24 - printed, 23);
        });
        end_session();
    }
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t printer;
extern void rendezvous(void);
extern int discard_pages(int pages);
static int cancelled;

int print_job(int pages) {
    check(pthread_mutex_lock(&printer));
    rendezvous();
    // The second rendezvous publishes the request before the worker checks it
    rendezvous();
    int remaining = cancelled ? discard_pages(pages) : pages;
    check(pthread_mutex_unlock(&printer));
    return remaining;
}

void cancel_job(void) {
    rendezvous();
    cancelled = 1;
    if (pthread_mutex_unlock(&printer) != EPERM) abort();
    rendezvous();
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&printer, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) { check(pthread_mutex_destroy(&printer)); }
*/
