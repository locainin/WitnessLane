//! The decoder treats a suffix of the original message as an independently allocated token

unsafe extern "C" {
    fn free(base: *mut std::ffi::c_void);
    fn channels(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [1, 10, 2, 20, 3, 30];
    let expected: [u8; 6] = [1, 2, 3, 10, 20, 30];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let prefix = b"id:";
        let mut message = prefix.to_vec();
        message.extend_from_slice(&input);
        let delimiter = message.iter().position(|&x| x == b':').unwrap();
        let (header, token) = message.split_at_mut(delimiter + 1);
        assert_eq!(token.len(), 6);
        channels(token.as_mut_ptr());
        assert_eq!(token, expected);
        assert_eq!(header, prefix);
        // INTENTIONAL UB: the token starts just after the delimiter in the message
        free(token.as_mut_ptr().cast());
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
