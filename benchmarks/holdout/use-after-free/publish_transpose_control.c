// A writer edits a private copy and keeps the published version intact for a reader

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void transpose(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8, 9};
    const uint8_t expected[] = {1, 4, 7, 2, 5, 8, 3, 6, 9};

    uint8_t *published = malloc(9);
    if (!published) abort();
    memcpy(published, input, 9);
    const uint8_t *reader = published;
    uint8_t *draft = malloc(9);
    if (!draft) abort();
    memcpy(draft, published, 9);
    transpose(draft);
    published = draft;
    if (memcmp(reader, input, 9) != 0) abort();
    free((void *)reader);
    if (memcmp(published, expected, 9) != 0) abort();
    free(published);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 9 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpose(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 9]>() };
    // Transpose the square tile across its main diagonal
    for i in 0..3 {
        for j in 0..i {
            data.swap(3 * i + j, 3 * j + i);
        }
    }
}
*/
