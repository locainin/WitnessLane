// Concurrent overlapping C memcpy and Rust FFI byte writes on one shared buffer
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rust_write_overlap(uint8_t *buf);

static pthread_barrier_t bar;

static void *worker(void *arg) {
    uint8_t *buf = (uint8_t *)arg;
    pthread_barrier_wait(&bar);
    rust_write_overlap(buf + 8);
    return NULL;
}

int main(void) {
    uint8_t *buf = (uint8_t *)calloc(32, 1);
    if (!buf) return EXIT_FAILURE;
    const char src[16] = "AAAAAAAAAAAAAAA";
    pthread_barrier_init(&bar, NULL, 2);
    pthread_t t;
    pthread_create(&t, NULL, worker, buf);
    pthread_barrier_wait(&bar);
    for (int i = 0; i < 16; ++i) memcpy(buf, src, 16);
    pthread_join(t, NULL);
    pthread_barrier_destroy(&bar);
    free(buf);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_write_overlap(buf: *mut u8) {
    if buf.is_null() {
        return;
    }
    for offset in 0..16_usize {
        // SAFETY: caller passes buf + 8 of a 32-byte allocation; concurrent C memcpy is intentional UB
        unsafe { buf.add(offset).write_volatile(b'B') };
    }
}
*/
