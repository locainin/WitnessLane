// Two subscribers read the value published before a three-party barrier

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_barrier_t ready;
static uint64_t bulletin;
extern void publish(uint64_t *destination);

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *subscriber(void *unused) {
    (void)unused;
    rendezvous();
    const volatile uint64_t *slot = &bulletin;
    if (*slot != 95) abort();
    return NULL;
}

int main(void) {
    pthread_t left, right;
    check(pthread_barrier_init(&ready, NULL, 3));
    check(pthread_create(&left, NULL, subscriber, NULL));
    check(pthread_create(&right, NULL, subscriber, NULL));
    publish(&bulletin);
    rendezvous();
    check(pthread_join(left, NULL));
    check(pthread_join(right, NULL));
    check(pthread_barrier_destroy(&ready));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller must publish before the subscribers read the destination
#[unsafe(no_mangle)]
pub unsafe extern "C" fn publish(destination: *mut u64) {
    unsafe { destination.write_volatile(95) };
}
*/
