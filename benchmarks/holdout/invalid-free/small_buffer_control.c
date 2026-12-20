// Short rows use inline storage and longer rows own a heap buffer

#include <stdint.h>
#include <stdlib.h>

extern void encode(uint8_t *output, size_t len);

static void write_row(size_t len) {
    uint8_t local[4];
    uint8_t *buffer = len <= sizeof local ? local : malloc(len);
    if (!buffer) abort();

    encode(buffer, len);
    if (buffer[0] != 1 || buffer[len - 1] != len) abort();
    if (buffer != local) free(buffer);
}

int main(void) {
    // Exercise the exact inline capacity and the first length that spills
    write_row(4);
    write_row(5);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies len writable bytes and retains ownership of the buffer
#[unsafe(no_mangle)]
pub unsafe extern "C" fn encode(output: *mut u8, len: usize) {
    for i in 0..len {
        // SAFETY: each index belongs to the selected row
        unsafe { output.add(i).write((i + 1) as u8) };
    }
}
*/
