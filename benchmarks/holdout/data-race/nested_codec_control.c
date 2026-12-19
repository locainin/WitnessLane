// The coordinator hands the frame to a nested worker and joins it before sealing

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint8_t frame[4];

extern void encode(uint8_t *payload);

static void *compress(void *unused) {
    (void)unused;
    encode(frame);
    return NULL;
}

static void *coordinate(void *unused) {
    (void)unused;
    frame[0] = 2;
    frame[1] = 5;
    frame[2] = 7;
    pthread_t codec;
    if (pthread_create(&codec, NULL, compress, NULL)) abort();
    if (pthread_join(codec, NULL)) abort();
    // The inner join makes every encoded byte available to the checksum
    frame[3] = frame[0] ^ frame[1] ^ frame[2];
    return NULL;
}

int main(void) {
    pthread_t coordinator;
    if (pthread_create(&coordinator, NULL, coordinate, NULL)) abort();
    if (pthread_join(coordinator, NULL)) abort();
    return frame[0] == 2 && frame[1] == 3 && frame[2] == 2 && frame[3] == 3
        ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// # Safety
/// The caller supplies three initialized bytes with exclusive access during encoding
#[unsafe(no_mangle)]
pub unsafe extern "C" fn encode(payload: *mut u8) {
    // Work backwards so both inputs to each difference retain their original values
    for i in (1..3).rev() {
        // SAFETY: both offsets are inside the three-byte payload
        unsafe {
            let delta = payload.add(i).read().wrapping_sub(payload.add(i - 1).read());
            payload.add(i).write(delta);
        }
    }
}
*/
