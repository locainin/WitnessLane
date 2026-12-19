// The reader caches a borrowed palette entry across replacement of the published version

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void palette(uint8_t *base);

int main(void) {
    const uint8_t input[] = {3, 1, 0, 1, 2, 0, 2};
    const uint8_t expected[] = {250, 60, 20, 60, 140, 20, 140};

    uint8_t *published = malloc(7);
    if (!published) abort();
    memcpy(published, input, 7);
    const uint8_t *reader = &published[2];
    uint8_t *draft = malloc(7);
    if (!draft) abort();
    memcpy(draft, published, 7);
    palette(draft);
    free(published);
    published = draft;
    if (memcmp(published, expected, 7) != 0) abort();
    // INTENTIONAL UB: replacing the version invalidated the reader's palette entry
    volatile uint8_t old_color = *reader;
    (void)old_color;
    free(published);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn palette(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Resolve indexed colors through a brightness palette
    let colors = [20, 60, 140, 250];
    for index in data {
        *index = colors[usize::from(*index)];
    }
}
*/
