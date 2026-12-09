#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t shared_value;
static pthread_barrier_t start;
extern void rust_write(uint32_t *value, void (*wait_for_start)(void));

void wait_for_start(void) {
    (void)pthread_barrier_wait(&start);
}

static void *c_writer(void *unused) {
    (void)unused;
    wait_for_start();
    shared_value = 11;
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_barrier_init(&start, NULL, 2) != 0) abort();
    if (pthread_create(&worker, NULL, c_writer, NULL) != 0) abort();
    rust_write(&shared_value, wait_for_start);
    if (pthread_join(worker, NULL) != 0) abort();
    if (pthread_barrier_destroy(&start) != 0) abort();
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_write(value: *mut u32, wait_for_start: extern "C" fn()) {
    wait_for_start();
    unsafe { *value = 22; }
}
*/
