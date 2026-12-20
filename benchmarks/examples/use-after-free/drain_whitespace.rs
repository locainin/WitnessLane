//! The dispatcher releases the queued input before the callback counts spaces

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn schedule(pending: *mut Option<unsafe extern "C" fn(*const u8) -> usize>);
}

fn main() {
    let input: [u8; 8] = [65, 32, 32, 66, 32, 32, 32, 67];

    // The dispatcher owns the allocation and lends a callback slot to C
    unsafe {
        let record = malloc(8).cast::<u8>();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 8);
        let mut pending = None;
        schedule(&raw mut pending);
        let apply = pending.take().expect("callback was not scheduled");
        free(record.cast());
        // INTENTIONAL UB: the queued callback reads the retired input
        std::hint::black_box(apply(record));
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef size_t (*counter)(const uint8_t *);

static size_t count_spaces(const uint8_t *record) {
    size_t spaces = 0;
    for (size_t i = 0; i < 8; ++i)
        spaces += record[i] == ' ';
    return spaces;
}

void schedule(counter *pending) {
    *pending = count_spaces;
}
*/
