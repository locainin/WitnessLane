//! A borrowed array field is updated while its enclosing heap object owns the storage

#[repr(C)]
struct Envelope {
    sequence: u32,
    payload: [u8; 8],
}

unsafe extern "C" {

    fn peaks(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 7, 2, 4, 4, 1, 6, 0];
    let expected: [u8; 8] = [0, 1, 0, 0, 0, 0, 1, 0];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let mut owner = Box::new(Envelope {
            sequence: 42,
            payload: input,
        });
        peaks(owner.payload.as_mut_ptr());
        assert_eq!(owner.payload, expected);
        assert_eq!(owner.sequence, 42);
        drop(owner);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void peaks(uint8_t *data) {
    // Mark strict local maxima, excluding the endpoints
    uint8_t previous = data[0];
    data[0] = 0;
    for (size_t i = 1; i < 8 - 1; ++i) {
        uint8_t current = data[i];
        data[i] = current > previous && current > data[i + 1];
        previous = current;
    }
    data[8 - 1] = 0;
}
*/
