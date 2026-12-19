//! The arena reuses a rewound scratch reservation while preserving an earlier record

unsafe extern "C" {
    fn forecast(base: *mut u8);
}

fn main() {
    let input: [u8; 7] = [4, 0, 0, 7, 0, 1, 0];
    let expected: [u8; 7] = [4, 4, 4, 7, 7, 1, 1];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let mut arena = Vec::<u8>::with_capacity(2 * 7);
        arena.extend_from_slice(&input);
        let checkpoint = arena.len();
        for _ in 0..2 {
            arena.extend_from_within(..checkpoint);
            let scratch = arena.as_mut_ptr().add(checkpoint);
            forecast(scratch);
            assert_eq!(scratch.cast::<[u8; 7]>().read(), expected);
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
