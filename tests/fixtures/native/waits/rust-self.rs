unsafe extern "C" {
    fn c_thread_id() -> i64;
    fn c_prepare(pass: i32);
    fn c_request();
    fn c_finish();
}

fn main() {
    let setting = std::env::var("WL_MODE").unwrap_or_default();
    let pass = setting == "pass";
    // SAFETY: The C side keeps its initialized mutex alive through c_finish
    unsafe { c_prepare(i32::from(pass)) };
    // SAFETY: This reads the current Linux thread identity without retaining data
    let tid = unsafe { c_thread_id() };
    println!("ready 0 {tid}");
    if setting == "blocked" {
        // Keep the owner alive while a second thread uses the same C request
        let ready = std::sync::Arc::new(std::sync::Barrier::new(2));
        let worker_ready = std::sync::Arc::clone(&ready);
        let _worker = std::thread::spawn(move || {
            worker_ready.wait();
            // SAFETY: The C function reads the current thread identity
            let waiter = unsafe { c_thread_id() };
            println!("waiter 0 {waiter}");
            // SAFETY: The owner keeps the initialized mutex alive
            unsafe { c_request() };
        });
        ready.wait();
        loop {
            std::thread::park();
        }
    }
    // SAFETY: The same thread owns the normal mutex unless the control released it
    unsafe { c_request() };
    // SAFETY: A returning request has released the mutex
    unsafe { c_finish() };
    println!("complete");
}

/* C
#define _GNU_SOURCE
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static pthread_mutex_t gate;

static void checked(int result) {
    if (result != 0) abort();
}

long c_thread_id(void) {
    return gettid();
}

void c_prepare(int pass) {
    pthread_mutexattr_t attributes;
    checked(pthread_mutexattr_init(&attributes));
    checked(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_NORMAL));
    checked(pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_PRIVATE));
    checked(pthread_mutex_init(&gate, &attributes));
    checked(pthread_mutexattr_destroy(&attributes));
    checked(pthread_mutex_lock(&gate));
    if (pass) checked(pthread_mutex_unlock(&gate));
}

void c_request(void) {
    if (dprintf(STDOUT_FILENO, "cross 0\n") < 0) abort();
    // A normal mutex blocks when its owner requests it again
    checked(pthread_mutex_lock(&gate));
    checked(pthread_mutex_unlock(&gate));
}

void c_finish(void) {
    checked(pthread_mutex_destroy(&gate));
}
END C */
