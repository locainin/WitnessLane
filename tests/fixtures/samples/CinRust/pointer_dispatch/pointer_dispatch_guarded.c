// Both updates hold the same mutex across the language boundary
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

struct Dispatch {
    uint32_t batch;
    uint32_t ready;
    uint32_t checksum;
};

static struct Dispatch order = { 91, 3, 77 };
static pthread_barrier_t start;
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;

extern void dispatch_rust_add(uint32_t *ready);

static void check(int status) {
    if (status != 0) abort();
}

static void wait_start(void) {
    int status = pthread_barrier_wait(&start);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static __attribute__((noinline)) void dispatch_c_add(uint32_t *ready) {
    uint32_t before = *(volatile uint32_t *)ready;
    *(volatile uint32_t *)ready = before + 5;
}

static void *dispatch_worker(void *arg) {
    struct Dispatch *task = arg;
    wait_start();
    check(pthread_mutex_lock(&gate));
    dispatch_c_add(&task->ready);
    check(pthread_mutex_unlock(&gate));
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (order.batch != 91 || order.checksum != 77) abort();
    check(pthread_barrier_init(&start, NULL, 2));
    check(pthread_create(&worker, NULL, dispatch_worker, &order));
    wait_start();
    check(pthread_mutex_lock(&gate));
    dispatch_rust_add(&order.ready);
    check(pthread_mutex_unlock(&gate));
    check(pthread_join(worker, NULL));
    check(pthread_barrier_destroy(&start));
    printf("ready=%u\n", order.ready);
    return order.ready == 15 ? 0 : 1;
}

/*
#[unsafe(no_mangle)]
#[inline(never)]
/// # Safety
/// `ready` must be valid, aligned, and exclusively accessible until the call ends
pub unsafe extern "C" fn dispatch_rust_add(ready: *mut u32) {
    // The caller holds the same mutex as the C worker
    unsafe {
        let before = ready.read_volatile();
        ready.write_volatile(before + 7);
    }
}
*/
