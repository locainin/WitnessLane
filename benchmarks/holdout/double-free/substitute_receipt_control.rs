//! The caller releases the input separately only when the editor returns a distinct result

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn edit(input: *mut u8, copy: u8) -> *mut u8;
}

fn main() {
    let input: [u8; 6] = [2, 23, 5, 4, 0, 19];
    let expected: [u8; 6] = [2, 46, 5, 20, 0, 0];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        for copy in [0, 1] {
            let original = malloc(6).cast::<u8>();
            assert!(!original.is_null());
            input.as_ptr().copy_to_nonoverlapping(original, 6);
            let result = edit(original, copy);
            assert!(!result.is_null());
            assert_eq!(result != original, copy != 0);
            assert_eq!(result.cast::<[u8; 6]>().read(), expected);
            if result != original {
                assert_eq!(original.cast::<[u8; 6]>().read(), input);
                free(original.cast());
            }
            free(result.cast());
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

uint8_t *edit(uint8_t *input, uint8_t copy) {
    uint8_t *result = input;
    if (copy) {
        result = malloc(6);
        if (!result) return NULL;
        memcpy(result, input, 6);
    }
    receipt(result);
    return result;
}
*/
