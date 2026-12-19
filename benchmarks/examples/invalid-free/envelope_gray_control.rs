//! A borrowed array field is updated while its enclosing heap object owns the storage

#[repr(C)]
struct Envelope {
    sequence: u32,
    payload: [u8; 6],
}

unsafe extern "C" {

    fn gray(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [30, 60, 90, 210, 120, 60];
    let expected: [u8; 6] = [60, 60, 60, 130, 130, 130];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut owner = Box::new(Envelope {
            sequence: 42,
            payload: input,
        });
        gray(owner.payload.as_mut_ptr());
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

void gray(uint8_t *data) {
    // Replace each RGB pixel with its mean intensity in all channels
    for (size_t i = 0; i < 6; i += 3) {
        unsigned mean = (data[i] + data[i + 1] + data[i + 2]) / 3;
        memset(data + i, (int)mean, 3);
    }
}
*/
