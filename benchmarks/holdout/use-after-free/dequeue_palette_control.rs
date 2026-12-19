//! Popping a queue node transfers its record to the consumer before destroying the node

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn palette(base: *mut u8);
}

fn main() {
    let input: [u8; 7] = [3, 1, 0, 1, 2, 0, 2];
    let expected: [u8; 7] = [250, 60, 20, 60, 140, 20, 140];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let mut pending = std::collections::VecDeque::new();
        for _ in 0..2 {
            let record = malloc(7).cast::<u8>();
            assert!(!record.is_null());
            input.as_ptr().copy_to_nonoverlapping(record, 7);
            pending.push_back(Box::new(record));
        }
        while let Some(node) = pending.pop_front() {
            let record = *node;
            drop(node);
            palette(record);
            assert_eq!(record.cast::<[u8; 7]>().read(), expected);
            free(record.cast());
        }
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void palette(uint8_t *data) {
    // Resolve indexed colors through a brightness palette
    const uint8_t colors[] = {20, 60, 140, 250};
    for (size_t i = 0; i < 7; ++i) {
        if (data[i] >= sizeof colors) abort();
        data[i] = colors[data[i]];
    }
}
*/
