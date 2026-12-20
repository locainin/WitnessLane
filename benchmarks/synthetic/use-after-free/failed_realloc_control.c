// Exercises a failed nonzero realloc without ending the original generation
// Reads and releases the original allocation after the failure

#include <stdint.h>
#include <stdlib.h>

extern uint32_t lb_failed_realloc_probe(uint8_t *value);

int main(void) {
    uint8_t *value = malloc(16);
    if (value == NULL) return EXIT_FAILURE;
    *value = UINT8_C(53);

    // Volatile keeps this impossible request as a runtime allocator input
    volatile size_t request_size = SIZE_MAX;
    uint8_t *grown = realloc(value, request_size);
    if (grown != NULL) {
        free(grown);
        return EXIT_FAILURE;
    }

    // A failed nonzero realloc preserves the original allocation
    const uint32_t observed = lb_failed_realloc_probe(value);
    const int correct = observed == UINT32_C(53) && *value == UINT8_C(53);
    free(value);
    return correct ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// Reads one byte from the allocation retained after realloc failure
///
/// # Safety
/// `value` must name one initialized live byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_failed_realloc_probe(value: *mut u8) -> u32 {
    // SAFETY: the failed realloc leaves this byte live
    u32::from(unsafe { *value })
}
*/
