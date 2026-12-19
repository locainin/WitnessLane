// A writer edits a private copy and keeps the published version intact for a reader

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gaps(uint8_t *base);

int main(void) {
    const uint8_t input[] = {15, 0, 23, 17, 0, 9, 0, 41};
    const uint8_t expected[] = {15, 19, 23, 17, 13, 9, 25, 41};

    uint8_t *published = malloc(8);
    if (!published) abort();
    memcpy(published, input, 8);
    const uint8_t *reader = published;
    uint8_t *draft = malloc(8);
    if (!draft) abort();
    memcpy(draft, published, 8);
    gaps(draft);
    published = draft;
    if (memcmp(reader, input, 8) != 0) abort();
    free((void *)reader);
    if (memcmp(published, expected, 8) != 0) abort();
    free(published);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gaps(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Interpolate isolated missing readings between known neighbors
    for i in 1..data.len() - 1 {
        if data[i] == 0 {
            data[i] = data[i - 1].midpoint(data[i + 1]);
        }
    }
}
*/
