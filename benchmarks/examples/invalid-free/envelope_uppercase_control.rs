//! A borrowed array field is updated while its enclosing heap object owns the storage

#[repr(C)]
struct Envelope {
    sequence: u32,
    payload: [u8; 6],
}

unsafe extern "C" {

    fn uppercase(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [97, 98, 47, 88, 55, 122];
    let expected: [u8; 6] = [65, 66, 47, 88, 55, 90];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut owner = Box::new(Envelope {
            sequence: 42,
            payload: input,
        });
        uppercase(owner.payload.as_mut_ptr());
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

void uppercase(uint8_t *data) {
    // Normalize lowercase letters while preserving digits and separators
    for (size_t i = 0; i < 6; ++i)
        if (data[i] >= 'a' && data[i] <= 'z') data[i] -= 'a' - 'A';
}
*/
