//! The mixer releases the scratch reservation separately when it rewinds the arena

unsafe extern "C" {
    fn free(base: *mut std::ffi::c_void);
    fn channels(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [1, 10, 2, 20, 3, 30];
    let expected: [u8; 6] = [1, 2, 3, 10, 20, 30];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut arena = Vec::<u8>::with_capacity(2 * 6);
        arena.extend_from_slice(&input);
        let checkpoint = arena.len();
        for pass in 0..2 {
            arena.extend_from_within(..checkpoint);
            let scratch = arena.as_mut_ptr().add(checkpoint);
            channels(scratch);
            assert_eq!(scratch.cast::<[u8; 6]>().read(), expected);
            // INTENTIONAL UB: the second scratch region still belongs to the arena
            if pass == 1 {
                free(scratch.cast());
            }
            arena.truncate(checkpoint);
        }
        assert_eq!(arena.as_slice(), input);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void channels(uint8_t *data) {
    // Separate interleaved stereo samples into left and right planes
    uint8_t stereo[6];
    memcpy(stereo, data, 6);
    for (size_t i = 0; i < 6 / 2; ++i) {
        data[i] = stereo[2 * i];
        data[6 / 2 + i] = stereo[2 * i + 1];
    }
}
*/
