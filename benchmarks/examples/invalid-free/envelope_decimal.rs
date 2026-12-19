//! The envelope destructor passes the payload field to the allocator

#[repr(C)]
struct Envelope {
    sequence: u32,
    payload: [u8; 6],
}

unsafe extern "C" {
    fn free(base: *mut std::ffi::c_void);
    fn decimal(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [21, 66, 144, 0, 0, 0];
    let expected: [u8; 6] = [1, 5, 4, 2, 9, 0];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut owner = Box::new(Envelope {
            sequence: 42,
            payload: input,
        });
        decimal(owner.payload.as_mut_ptr());
        assert_eq!(owner.payload, expected);
        assert_eq!(owner.sequence, 42);
        // INTENTIONAL UB: the payload starts after the sequence field
        free(owner.payload.as_mut_ptr().cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void decimal(uint8_t *data) {
    // Unpack the decimal nibbles of each packed price into separate digits
    for (size_t i = 6 / 2; i > 0; --i) {
        uint8_t pair = data[i - 1];
        data[2 * i - 2] = pair >> 4;
        data[2 * i - 1] = pair & 15;
    }
}
*/
