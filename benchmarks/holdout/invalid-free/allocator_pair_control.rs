//! C allocates and retires the result while Rust owns the boxed input

unsafe extern "C" {
    fn duplicate_value(input: *const u32) -> *mut u32;
    fn finish(result: *mut u32) -> u32;
}

fn main() {
    let input = Box::new(20_u32);
    // SAFETY: C copies the value without retaining the borrowed input
    let result = unsafe { duplicate_value(&*input) };
    assert!(!result.is_null());
    drop(input);

    // SAFETY: only the distinct C allocation goes back to its destructor
    unsafe {
        *result += 2;
        assert_eq!(finish(result), 22);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t *duplicate_value(const uint32_t *input) {
    uint32_t *result = malloc(sizeof *result);
    if (result) *result = *input;
    return result;
}

uint32_t finish(uint32_t *result) {
    uint32_t value = *result;
    free(result);
    return value;
}
*/
