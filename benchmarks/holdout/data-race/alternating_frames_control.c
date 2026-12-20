// Display and render use opposite buffers until both reach the frame boundary

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static pthread_barrier_t swap;
static uint32_t frames[2] = {1, 0};

extern void draw(uint32_t *frame, uint32_t side);

static void finish_frame(void) {
    int result = pthread_barrier_wait(&swap);
    if (result != 0 && result != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *render(void *unused) {
    (void)unused;
    for (uint32_t i = 0; i < 4; ++i) {
        draw(&frames[1 - i % 2], i + 2);
        finish_frame();
    }
    return NULL;
}

int main(void) {
    if (pthread_barrier_init(&swap, NULL, 2)) abort();
    pthread_t producer;
    if (pthread_create(&producer, NULL, render, NULL)) abort();
    uint32_t displayed = 0;
    for (uint32_t i = 0; i < 4; ++i) {
        displayed += frames[i % 2];
        // Only after the display read finishes may the renderer reuse this slot
        finish_frame();
    }
    if (pthread_join(producer, NULL)) abort();
    if (pthread_barrier_destroy(&swap)) abort();
    return displayed == 30 && frames[0] == 25 && frames[1] == 16 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// # Safety
/// The caller must own the writable back buffer for the duration of this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn draw(frame: *mut u32, side: u32) {
    // SAFETY: the renderer holds exclusive access to this frame until the swap
    unsafe { frame.write(side.wrapping_mul(side)) };
}
*/
