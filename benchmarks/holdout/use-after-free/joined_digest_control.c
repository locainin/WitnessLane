// The worker borrows the input until the owner joins it and reads the result

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint8_t checksum(const uint8_t *bytes);

static void *digest(void *context) {
    uint8_t *frame = context;
    frame[3] = checksum(frame);
    return NULL;
}

int main(void) {
    uint8_t *frame = malloc(4);
    if (!frame) abort();
    frame[0] = 8;
    frame[1] = 5;
    frame[2] = 2;

    pthread_t worker;
    if (pthread_create(&worker, NULL, digest, frame)) abort();
    if (pthread_join(worker, NULL)) abort();
    if (frame[3] != 15) abort();
    free(frame);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller keeps three initialized bytes readable throughout this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn checksum(bytes: *const u8) -> u8 {
    // SAFETY: the worker has exclusive use of the frame until the join
    unsafe { bytes.read() ^ bytes.add(1).read() ^ bytes.add(2).read() }
}
*/
