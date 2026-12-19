//! The receiver reports which batch entries it retired and leaves the remainder to the sender

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn receipt(base: *mut u8);
    fn accept_batch(batch: *const *mut u8, capacity: u8) -> u8;
}

fn main() {
    let input: [u8; 6] = [2, 23, 5, 4, 0, 19];
    let expected: [u8; 6] = [2, 46, 5, 20, 0, 0];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut batch = [std::ptr::null_mut::<u8>(); 3];
        for entry in &mut batch {
            let record = malloc(6).cast::<u8>();
            assert!(!record.is_null());
            input.as_ptr().copy_to_nonoverlapping(record, 6);
            receipt(record);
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

void receipt(uint8_t *data) {
    // Compute line totals from quantity and unit price
    for (size_t i = 0; i < 6; i += 2)
        data[i + 1] *= data[i];
}

uint8_t accept_batch(uint8_t *const *batch, uint8_t capacity) {
    uint8_t count = capacity < 3 ? capacity : 3;
    for (uint8_t i = 0; i < count; ++i)
        free(batch[i]);
    return count;
}
*/
