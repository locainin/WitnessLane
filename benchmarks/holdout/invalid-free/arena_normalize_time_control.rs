//! The arena reuses a rewound scratch reservation while preserving an earlier record

unsafe extern "C" {
    fn normalize_time(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [23, 75, 13, 15, 9, 122];
    let expected: [u8; 6] = [0, 15, 13, 15, 11, 2];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut arena = Vec::<u8>::with_capacity(2 * 6);
        arena.extend_from_slice(&input);
        let checkpoint = arena.len();
        for _ in 0..2 {
            arena.extend_from_within(..checkpoint);
            let scratch = arena.as_mut_ptr().add(checkpoint);
            normalize_time(scratch);
            assert_eq!(scratch.cast::<[u8; 6]>().read(), expected);
            // Truncate drops the reservation and keeps the arena allocation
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

void normalize_time(uint8_t *data) {
    // Normalize minute overflow in a sequence of hour and minute pairs
    for (size_t i = 0; i < 6; i += 2) {
        data[i] = (data[i] + data[i + 1] / 60) % 24;
        data[i + 1] %= 60;
    }
}
*/
