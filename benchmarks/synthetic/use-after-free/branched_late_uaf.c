// Hides a stale host read behind a branch-selected local alias
// Adds a bounded volatile access prelude while the generation is live
// Remains below the recorder preview limit used by ordinary captures

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern uint32_t lb_late_probe(uint8_t *value);

int main(int argc, char **argv) {
    uint8_t *value = malloc(sizeof(*value));
    if (value == NULL) return EXIT_FAILURE;
    (void)argv;

    // Volatile keeps the unrolled prelude observable without loop generations
    volatile uint8_t *active = value;
    *active = UINT8_C(0x9e);
    *active = (uint8_t)((*active ^ UINT8_C(0x1b)) + UINT8_C(1));
    *active = (uint8_t)((*active ^ UINT8_C(0x51)) + UINT8_C(2));
    *active = (uint8_t)((*active ^ UINT8_C(0x6e)) + UINT8_C(3));
    *active = (uint8_t)((*active ^ UINT8_C(0x94)) + UINT8_C(5));
    *active = (uint8_t)((*active ^ UINT8_C(0xda)) + UINT8_C(8));
    *active = (uint8_t)((*active ^ UINT8_C(0xa2)) + UINT8_C(13));
    *active = (uint8_t)((*active ^ UINT8_C(0x9f)) + UINT8_C(21));
    *active = (uint8_t)((*active ^ UINT8_C(0xc1)) + UINT8_C(34));
    *active = (uint8_t)((*active ^ UINT8_C(0x91)) + UINT8_C(55));
    *active = (uint8_t)((*active ^ UINT8_C(0xd6)) + UINT8_C(89));
    *active = (uint8_t)((*active ^ UINT8_C(0x8c)) + UINT8_C(144));
    *active = (uint8_t)((*active ^ UINT8_C(0xdb)) + UINT8_C(233));
    const uint8_t digest = *active;

    // The supported branch chooses this generation or null without offsetting it
    uint8_t *selected = argc > 0 ? value : NULL;
    if (selected == NULL) {
        free(value);
        return EXIT_FAILURE;
    }
    const uint32_t foreign = lb_late_probe(selected);
    free(value);

    // INTENTIONAL UB: the ordinary branch retains the released generation
    const uint8_t observed = *(volatile uint8_t *)selected;
    printf("digest=%u foreign=%u observed=%u\n", (unsigned)digest, foreign, (unsigned)observed);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Reads a nullable scalar pointer without storing it
///
/// # Safety
/// A non-null pointer must name one live readable byte during this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_late_probe(value: *mut u8) -> u32 {
    // SAFETY: the caller invokes this before releasing the selected allocation
    u32::from(unsafe { *value }.rotate_right(3)) ^ 0xa24b_aed4
}
*/
