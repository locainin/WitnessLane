// The consumer acknowledges each item before the next write reuses the slot

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static uint32_t item;
extern void stream_wait(void);
extern void send_item(uint32_t *destination, uint32_t index);

static void *stream(void *unused) {
    (void)unused;
    for (uint32_t i = 1; i <= 4; ++i) {
        send_item(&item, i);
        stream_wait();
        stream_wait();
    }
    return NULL;
}

int main(void) {
    pthread_t sender;
    check(pthread_create(&sender, NULL, stream, NULL));
    const volatile uint32_t *current = &item;
    for (uint32_t i = 1; i <= 4; ++i) {
        stream_wait();
        if (*current != i * i) abort();
        stream_wait();
    }
    check(pthread_join(sender, NULL));
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::sync::Barrier;

static CHANNEL: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn stream_wait() {
    CHANNEL.wait();
}

/// # Safety
/// The caller must own the slot until the current item is published
#[unsafe(no_mangle)]
pub unsafe extern "C" fn send_item(destination: *mut u32, index: u32) {
    unsafe { destination.write_volatile(index.wrapping_mul(index)) };
}
*/
