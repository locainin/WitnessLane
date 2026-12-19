//! The caller releases the input separately only when the editor returns a distinct result

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn edit(input: *mut u8, copy: u8) -> *mut u8;
}

fn main() {
    let input: [u8; 5] = [4, 9, 1, 8, 2];
    let expected: [u8; 5] = [9, 1, 8, 2, 4];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        for copy in [0, 1] {
            let original = malloc(5).cast::<u8>();
            assert!(!original.is_null());
            input.as_ptr().copy_to_nonoverlapping(original, 5);
            let result = edit(original, copy);
            assert!(!result.is_null());
            assert_eq!(result != original, copy != 0);
            assert_eq!(result.cast::<[u8; 5]>().read(), expected);
            if result != original {
                assert_eq!(original.cast::<[u8; 5]>().read(), input);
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

void rotation(uint8_t *data) {
    // Advance the duty roster by one shift
    uint8_t first = data[0];
    memmove(data, data + 1, 5 - 1);
    data[5 - 1] = first;
}

uint8_t *edit(uint8_t *input, uint8_t copy) {
    uint8_t *result = input;
    if (copy) {
        result = malloc(5);
        if (!result) return NULL;
        memcpy(result, input, 5);
    }
    rotation(result);
    return result;
}
*/
