//! The queue reads the completed job through the old node after popping it

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn gaps(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [15, 0, 23, 17, 0, 9, 0, 41];
    let expected: [u8; 8] = [15, 19, 23, 17, 13, 9, 25, 41];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let mut pending = std::collections::VecDeque::new();
        for _ in 0..2 {
            let record = malloc(8).cast::<u8>();
            assert!(!record.is_null());
            input.as_ptr().copy_to_nonoverlapping(record, 8);
            pending.push_back(Box::new(record));
        }
        while let Some(node) = pending.pop_front() {
            let ticket = &raw const *node;
            let record = *node;
            drop(node);
            gaps(record);
            assert_eq!(record.cast::<[u8; 8]>().read(), expected);
            // INTENTIONAL UB: the payload survived the pop but its node did not
            std::hint::black_box(ticket.read());
            free(record.cast());
        }
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gaps(uint8_t *data) {
    // Interpolate isolated missing readings between known neighbors
    for (size_t i = 1; i < 8 - 1; ++i)
        if (!data[i]) data[i] = (data[i - 1] + data[i + 1]) / 2;
}
*/
