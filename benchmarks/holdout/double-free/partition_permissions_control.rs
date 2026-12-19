//! The receiver reports which batch entries it retired and leaves the remainder to the sender

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn permissions(base: *mut u8);
    fn accept_batch(batch: *const *mut u8, capacity: u8) -> u8;
}

fn main() {
    let input: [u8; 6] = [0, 1, 6, 127, 255, 64];
    let expected: [u8; 6] = [0, 1, 2, 7, 8, 1];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut batch = [std::ptr::null_mut::<u8>(); 3];
        for entry in &mut batch {
            let record = malloc(6).cast::<u8>();
            assert!(!record.is_null());
            input.as_ptr().copy_to_nonoverlapping(record, 6);
            permissions(record);
            assert_eq!(record.cast::<[u8; 6]>().read(), expected);
            *entry = record;
        }
        let retired = accept_batch(batch.as_ptr(), 2);
        assert_eq!(retired, 2);
        // Only the unaccepted suffix still contains live pointers
        for &record in &batch[usize::from(retired)..] {
            free(record.cast());
        }
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void permissions(uint8_t *data) {
    // Count enabled permission bits per record
    for (size_t i = 0; i < 6; ++i) {
        uint8_t mask = data[i];
        data[i] = 0;
        while (mask) {
            mask &= mask - 1;
            ++data[i];
        }
    }
}

uint8_t accept_batch(uint8_t *const *batch, uint8_t capacity) {
    uint8_t count = capacity < 3 ? capacity : 3;
    for (uint8_t i = 0; i < count; ++i)
        free(batch[i]);
    return count;
}
*/
