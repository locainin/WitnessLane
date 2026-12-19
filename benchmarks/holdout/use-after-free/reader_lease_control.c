// A final reader retains the message after the producer drops its claim

#include <stdint.h>
#include <stdlib.h>

extern uint32_t read_and_release(uint8_t *message);

static void release(uint8_t *message) {
    if (--message[0] == 0) free(message);
}

int main(void) {
    uint8_t *message = malloc(3);
    if (!message) abort();
    message[0] = 1;
    message[1] = 31;
    message[2] = 11;

    // The second claim keeps the allocation alive across the producer's release
    ++message[0];
    release(message);
    if (read_and_release(message) != 42) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn free(base: *mut std::ffi::c_void);
}

/// # Safety
/// The caller transfers the last claim on a three-byte libc allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn read_and_release(message: *mut u8) -> u32 {
    // SAFETY: only this reader remains and it returns the sum by value
    unsafe {
        assert_eq!(message.read(), 1);
        let sum = u32::from(message.add(1).read()) + u32::from(message.add(2).read());
        free(message.cast());
        sum
    }
}
*/
