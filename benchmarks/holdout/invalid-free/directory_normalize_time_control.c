// An offset table locates the editable record inside a single heap archive

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void normalize_time(uint8_t *base);
extern uint8_t *locate(uint8_t *archive, size_t index);

int main(void) {
    const uint8_t input[] = {23, 75, 13, 15, 9, 122};
    const uint8_t expected[] = {0, 15, 13, 15, 11, 2};

    uint8_t *archive = malloc(2 + 2 * 6);
    if (!archive) abort();
    archive[0] = 2;
    archive[1] = 2 + 6;
    memset(archive + 2, 0xa5, 6);
    memcpy(archive + 2 + 6, input, 6);
    uint8_t *record = locate(archive, 1);
    if (record != archive + 2 + 6) abort();
    normalize_time(record);
    if (memcmp(record, expected, 6) != 0) abort();
    for (size_t i = 0; i < 6; ++i)
        if (archive[2 + i] != 0xa5) abort();
    free(archive);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn normalize_time(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize minute overflow in a sequence of hour and minute pairs
    for time in data.chunks_exact_mut(2) {
        time[0] = (time[0] + time[1] / 60) % 24;
        time[1] %= 60;
    }
}

/// # Safety
/// The caller lends a live archive of 2 + 2 * 6 bytes with two initialized offsets
#[unsafe(no_mangle)]
pub unsafe extern "C" fn locate(archive: *mut u8, index: usize) -> *mut u8 {
    if index >= 2 {
        return std::ptr::null_mut();
    }
    // SAFETY: index selects an offset and the checked range leaves a complete record
    unsafe {
        let offset = usize::from(archive.add(index).read());
        if !(2..=2 + 6).contains(&offset) {
            return std::ptr::null_mut();
        }
        archive.add(offset)
    }
}
*/
