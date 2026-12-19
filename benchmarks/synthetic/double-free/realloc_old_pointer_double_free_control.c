// Release only the new generation after a successful realloc

#include <stdint.h>
#include <stdlib.h>

extern uint32_t lb_realloc_release_probe(uint8_t *value);

int main(void) {
    uint8_t *value = malloc(64);
    if (value == NULL) return EXIT_FAILURE;
    *value = UINT8_C(67);
    const uint32_t live = lb_realloc_release_probe(value);
    if (live != UINT32_C(67)) {
        free(value);
        return EXIT_FAILURE;
    }

    // A successful nonzero realloc releases the original generation
    uint8_t *grown = realloc(value, 2U * 1024U * 1024U);
    if (grown == NULL) {
        free(value);
        return EXIT_FAILURE;
    }

    free(grown);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Reads one byte before the original allocation is resized
///
/// # Safety
/// `value` must name one initialized live byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_realloc_release_probe(value: *mut u8) -> u32 {
    // SAFETY: the host calls while the original generation is live
    u32::from(unsafe { *value })
}
*/
