//! The assembler retires fragments as it transfers their bytes into a contiguous record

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
        let (head, tail) = input.split_at(8 / 2);
        let parts = [Box::<[u8]>::from(head), Box::<[u8]>::from(tail)];
        let record = malloc(8).cast::<u8>();
        assert!(!record.is_null());
        let mut offset = 0;
        for part in parts {
            part.as_ptr()
                .copy_to_nonoverlapping(record.add(offset), part.len());
            offset += part.len();
            drop(part);
        }
        gaps(record);
        assert_eq!(record.cast::<[u8; 8]>().read(), expected);
        free(record.cast());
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
