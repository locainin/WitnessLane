use std::sync::{Barrier, Mutex};
use std::thread;

static FIRST: Mutex<()> = Mutex::new(());
static SECOND: Mutex<()> = Mutex::new(());
static THIRD: Mutex<()> = Mutex::new(());
static FOURTH: Mutex<()> = Mutex::new(());
const BLOCKED: i32 = 1;
const DISJOINT: i32 = 2;
const PARTIAL: i32 = 4;
const BLOCKED_1: i32 = 8;

unsafe extern "C" {
    fn c_thread_id() -> i64;
    fn c_bridge(index: i32, flags: i32);
}

fn mutex(index: i32) -> &'static Mutex<()> {
    match index {
        0 => &FIRST,
        1 => &SECOND,
        2 => &THIRD,
        3 => &FOURTH,
        _ => std::process::abort(),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn rust_request(index: i32, flags: i32) {
    // One holder stays idle, leaving an open chain
    if (flags & BLOCKED != 0 && index == 2) || (flags & BLOCKED_1 != 0 && index == 1) {
        loop {
            thread::park();
        }
    }
    if flags & PARTIAL != 0 && index >= 2 {
        return;
    }
    println!("request {index}");
    let next = if flags & DISJOINT != 0 {
        index ^ 1
    } else {
        (index + 1) % 3
    };
    match mutex(next).lock() {
        Ok(guard) => drop(guard),
        Err(_) => std::process::abort(),
    }
}

fn work(index: i32, pass: bool, flags: i32, ready: &Barrier) {
    // Separate acquisition sites keep the three mutex lifetimes distinguishable
    let guard = match index {
        0 => FIRST.lock(),
        1 => SECOND.lock(),
        2 => THIRD.lock(),
        3 => FOURTH.lock(),
        _ => std::process::abort(),
    }
    .expect("worker lock poisoned");
    // SAFETY: The C function returns the current Linux thread identity
    let tid = unsafe { c_thread_id() };
    println!("ready {index} {tid}");
    let held = if pass || (flags & PARTIAL != 0 && index >= 2) {
        drop(guard);
        None
    } else {
        Some(guard)
    };
    ready.wait();
    // SAFETY: The bridge does not retain data and returns only after the request
    unsafe { c_bridge(index, flags) };
    drop(held);
}

fn main() {
    let setting = std::env::var("WL_MODE").unwrap_or_default();
    let pass = setting == "pass" || setting == "combined-rejected";
    let disjoint = setting == "disjoint" || setting == "disjoint-partial";
    let flags = i32::from(setting == "blocked") * BLOCKED
        | i32::from(disjoint) * DISJOINT
        | i32::from(setting == "disjoint-partial") * PARTIAL
        | i32::from(setting == "blocked-1") * BLOCKED_1;
    if matches!(
        setting.as_str(),
        "combined" | "combined-rejected" | "combined-cycle"
    ) {
        // SAFETY: This bridge completes the error-checking operation before workers start
        unsafe { c_bridge(-1, i32::from(setting != "combined-cycle")) };
    }
    let count = if disjoint { 4 } else { 3 };
    let ready = Barrier::new(count as usize);
    thread::scope(|scope| {
        for index in 0..count {
            let ready = &ready;
            scope.spawn(move || work(index, pass, flags, ready));
        }
    });
    println!("complete");
}

/* C
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static pthread_mutex_t rejected;
extern void rust_request(int index, int flags);

static void checked(int result) {
    if (result != 0) abort();
}

static void errorcheck(int trigger) {
    pthread_mutexattr_t attributes;
    checked(pthread_mutexattr_init(&attributes));
    checked(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_ERRORCHECK));
    checked(pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_PRIVATE));
    checked(pthread_mutex_init(&rejected, &attributes));
    checked(pthread_mutexattr_destroy(&attributes));
    checked(pthread_mutex_lock(&rejected));
    if (trigger) {
        int result = pthread_mutex_lock(&rejected);
        if (result != EDEADLK) abort();
        if (dprintf(STDOUT_FILENO, "rejected %ld %d\n", (long)gettid(), result) < 0) abort();
    }
    checked(pthread_mutex_unlock(&rejected));
    checked(pthread_mutex_destroy(&rejected));
}

long c_thread_id(void) {
    return gettid();
}

void c_bridge(int index, int flags) {
    if (dprintf(STDOUT_FILENO, "cross %d\n", index) < 0) abort();
    if (index == -1) errorcheck(flags);
    else rust_request(index, flags);
}
END C */
