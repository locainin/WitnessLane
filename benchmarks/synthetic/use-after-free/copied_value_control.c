// Retain only a scalar copy when the source allocation expires
// Check the value so a missing peer call fails the control

#include <stdint.h>
#include <stdlib.h>

extern int inspect(uint8_t *value);

int main(void) {
    uint8_t *base = malloc(16);
    if (base == NULL) return EXIT_FAILURE;
    base[0] = 37;
    uint8_t copy = base[0];
    free(base);
    int result = inspect(&copy);
    return result == 37 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// Read the live byte during the call without retaining the pointer
///
/// # Safety
/// The caller must provide one initialized byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inspect(value: *mut u8) -> i32 {
    // SAFETY: the caller keeps the byte live for this borrow
    i32::from(unsafe { value.read_volatile() })
}
*/
