// INTENTIONAL UB: reversing the two meetings leaves producer and consumer unordered

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_barrier_t output;
static uint16_t sample;
extern void input_ready(void);
extern uint16_t consume(const uint16_t *address);

static void output_ready(void) {
    int status = pthread_barrier_wait(&output);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *produce(void *unused) {
    (void)unused;
    sample = 73;
    input_ready();
    return NULL;
}

static void *inspect(void *unused) {
    (void)unused;
    output_ready();
    (void)consume(&sample);
    return NULL;
}

int main(void) {
    pthread_t writer, reader;
    check(pthread_barrier_init(&output, NULL, 2));
    check(pthread_create(&writer, NULL, produce, NULL));
    check(pthread_create(&reader, NULL, inspect, NULL));
    output_ready();
    input_ready();
    check(pthread_join(writer, NULL));
    check(pthread_join(reader, NULL));
    check(pthread_barrier_destroy(&output));
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::sync::Barrier;

static INPUT: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn input_ready() {
    INPUT.wait();
}

/// # Safety
/// The caller must supply a live sample after the producer finishes writing
#[unsafe(no_mangle)]
pub unsafe extern "C" fn consume(address: *const u16) -> u16 {
    unsafe { address.read_volatile() }
}
*/
