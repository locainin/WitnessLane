// C thread protects shared counter with a mutex while Rust FFI writes it unlocked
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void rust_unlocked_write(uint32_t *slot);

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t bar;
static uint32_t shared = 0;

static void *w1(void *arg) {
    (void)arg;
    pthread_barrier_wait(&bar);
    for (uint32_t i = 0; i < 64; ++i) {
        pthread_mutex_lock(&mu);
        volatile uint32_t *slot = &shared;
        *slot = i + 1U;
        pthread_mutex_unlock(&mu);
    }
    return NULL;
}

static void *w2(void *arg) {
    (void)arg;
    pthread_barrier_wait(&bar);
    // Bug: Rust FFI updates shared without acquiring mu
    rust_unlocked_write(&shared);
    return NULL;
}

int main(void) {
    pthread_barrier_init(&bar, NULL, 2);
    pthread_t t1, t2;
    if (pthread_create(&t1, NULL, w1, NULL) != 0) abort();
    if (pthread_create(&t2, NULL, w2, NULL) != 0) abort();
    if (pthread_join(t1, NULL) != 0) abort();
    if (pthread_join(t2, NULL) != 0) abort();
    pthread_barrier_destroy(&bar);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_unlocked_write(slot: *mut u32) {
    if slot.is_null() {
        return;
    }
    for i in 0..64_u32 {
        unsafe { slot.write_volatile(i.wrapping_add(100)) };
    }
}
*/
