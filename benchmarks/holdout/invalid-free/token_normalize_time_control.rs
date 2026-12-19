//! A delimiter search yields a borrowed suffix and the original message remains the only owner

unsafe extern "C" {
    fn normalize_time(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [23, 75, 13, 15, 9, 122];
    let expected: [u8; 6] = [0, 15, 13, 15, 11, 2];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let prefix = b"id:";
        let mut message = prefix.to_vec();
        message.extend_from_slice(&input);
        let delimiter = message.iter().position(|&x| x == b':').unwrap();
        let (header, token) = message.split_at_mut(delimiter + 1);
        assert_eq!(token.len(), 6);
        normalize_time(token.as_mut_ptr());
        assert_eq!(token, expected);
        assert_eq!(header, prefix);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void normalize_time(uint8_t *data) {
    // Normalize minute overflow in a sequence of hour and minute pairs
    for (size_t i = 0; i < 6; i += 2) {
        data[i] = (data[i] + data[i + 1] / 60) % 24;
        data[i + 1] %= 60;
    }
}
*/
