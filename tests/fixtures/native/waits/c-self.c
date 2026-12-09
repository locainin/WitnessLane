#define _GNU_SOURCE
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static pthread_mutex_t gate;
static pthread_barrier_t control_ready;
extern void rust_bridge(void);

static void checked(int result) {
    if (result != 0) abort();
}

void c_request(void) {
    // The caller still owns this normal mutex in the cycle run
    checked(pthread_mutex_lock(&gate));
    checked(pthread_mutex_unlock(&gate));
}

static void wait_for_control(void) {
    int result = pthread_barrier_wait(&control_ready);
    if (result != 0 && result != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *blocked_request(void *unused) {
    (void)unused;
    wait_for_control();
    if (dprintf(STDOUT_FILENO, "waiter 0 %ld\n", (long)gettid()) < 0) abort();
    rust_bridge();
    return NULL;
}

int main(void) {
    pthread_mutexattr_t attributes;
    checked(pthread_mutexattr_init(&attributes));
    checked(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_NORMAL));
    checked(pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_PRIVATE));
    checked(pthread_mutex_init(&gate, &attributes));
    checked(pthread_mutexattr_destroy(&attributes));

    checked(pthread_mutex_lock(&gate));
    if (dprintf(STDOUT_FILENO, "ready 0 %ld\n", (long)gettid()) < 0) abort();
    const char *setting = getenv("WL_MODE");
    if (setting && strcmp(setting, "blocked") == 0) {
        // The main thread owns the mutex while the worker takes the same request path
        checked(pthread_barrier_init(&control_ready, NULL, 2));
        pthread_t worker;
        checked(pthread_create(&worker, NULL, blocked_request, NULL));
        wait_for_control();
        for (;;) pause();
    }
    if (setting && strcmp(setting, "pass") == 0) checked(pthread_mutex_unlock(&gate));
    rust_bridge();
    checked(pthread_mutex_destroy(&gate));
    puts("complete");
    return 0;
}

/* RUST
unsafe extern "C" {
    fn c_request();
}

#[unsafe(no_mangle)]
pub extern "C" fn rust_bridge() {
    println!("cross 0");
    // SAFETY: C initialized the mutex before calling this bridge
    unsafe { c_request() };
}
END RUST */
