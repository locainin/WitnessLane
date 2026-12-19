//! A delimiter search yields a borrowed suffix and the original message remains the only owner

unsafe extern "C" {
    fn forecast(base: *mut u8);
}

fn main() {
    let input: [u8; 7] = [4, 0, 0, 7, 0, 1, 0];
    let expected: [u8; 7] = [4, 4, 4, 7, 7, 1, 1];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let prefix = b"id:";
        let mut message = prefix.to_vec();
        message.extend_from_slice(&input);
        let delimiter = message.iter().position(|&x| x == b':').unwrap();
        let (header, token) = message.split_at_mut(delimiter + 1);
        assert_eq!(token.len(), 7);
        forecast(token.as_mut_ptr());
        assert_eq!(token, expected);
        assert_eq!(header, prefix);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void forecast(uint8_t *data) {
    // Propagate the most recent forecast into missing time slots
    uint8_t last = 0;
    for (size_t i = 0; i < 7; ++i) {
        if (data[i])
            last = data[i];
        else
            data[i] = last;
    }
}
*/
