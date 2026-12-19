// The caller releases the input separately only when the editor returns a distinct result

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern uint8_t *edit(uint8_t *input, uint8_t copy);

int main(void) {
    const uint8_t input[] = {2, 23, 5, 4, 0, 19};
    const uint8_t expected[] = {2, 46, 5, 20, 0, 0};

    for (uint8_t copy = 0; copy <= 1; ++copy) {
        uint8_t *input_record = malloc(6);
        if (!input_record) abort();
        memcpy(input_record, input, 6);
        uint8_t *result = edit(input_record, copy);
        if (!result) abort();
        if ((result != input_record) != copy) abort();
        if (memcmp(result, expected, 6) != 0) abort();
        if (result != input_record) {
            if (memcmp(input_record, input, 6) != 0) abort();
            free(input_record);
        }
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
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn receipt(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Compute line totals from quantity and unit price
    for line in data.chunks_exact_mut(2) {
        line[1] *= line[0];
    }
}

/// # Safety
/// The caller provides 6 initialized writable bytes and owns any new result
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edit(input: *mut u8, copy: u8) -> *mut u8 {
    // SAFETY: a successful copy has independent storage for the full input
    unsafe {
        let result = if copy == 0 {
            input
        } else {
            let fresh = malloc(6).cast::<u8>();
            if fresh.is_null() {
                return fresh;
            }
            input.copy_to_nonoverlapping(fresh, 6);
            fresh
        };
        receipt(result);
        result
    }
}
*/
