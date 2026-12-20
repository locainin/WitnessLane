// The caller assumes an in-place rotation returns a new allocation

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern uint8_t *edit(uint8_t *input, uint8_t copy);

int main(void) {
    const uint8_t input[] = {4, 9, 1, 8, 2};
    const uint8_t expected[] = {9, 1, 8, 2, 4};

    for (int copy = 1; copy >= 0; --copy) {
        uint8_t *input_record = malloc(5);
        if (!input_record) abort();
        memcpy(input_record, input, 5);
        uint8_t *result = edit(input_record, copy);
        if (!result) abort();
        if ((result != input_record) != copy) abort();
        if (memcmp(result, expected, 5) != 0) abort();
        free(input_record);
        // INTENTIONAL UB: the second rotation returned the original owner
        free(result);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
}

/// # Safety
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rotation(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Advance the duty roster by one shift
    data.rotate_left(1);
}

/// # Safety
/// The caller provides 5 initialized writable bytes and owns any new result
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edit(input: *mut u8, copy: u8) -> *mut u8 {
    // SAFETY: a successful copy has independent storage for the full input
    unsafe {
        let result = if copy == 0 {
            input
        } else {
            let fresh = malloc(5).cast::<u8>();
            if fresh.is_null() {
                return fresh;
            }
            input.copy_to_nonoverlapping(fresh, 5);
            fresh
        };
        rotation(result);
        result
    }
}
*/
