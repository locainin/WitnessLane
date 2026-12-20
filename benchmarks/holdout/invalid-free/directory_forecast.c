// The archive reader assumes the directory lookup returns an independently owned record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void forecast(uint8_t *base);
extern uint8_t *locate(uint8_t *archive, size_t index);

int main(void) {
    const uint8_t input[] = {4, 0, 0, 7, 0, 1, 0};
    const uint8_t expected[] = {4, 4, 4, 7, 7, 1, 1};

    uint8_t *archive = malloc(2 + 2 * 7);
    if (!archive) abort();
    archive[0] = 2;
    archive[1] = 2 + 7;
    memset(archive + 2, 0xa5, 7);
    memcpy(archive + 2 + 7, input, 7);
    uint8_t *record = locate(archive, 1);
    if (record != archive + 2 + 7) abort();
    forecast(record);
    if (memcmp(record, expected, 7) != 0) abort();
    for (size_t i = 0; i < 7; ++i)
        if (archive[2 + i] != 0xa5) abort();
    // INTENTIONAL UB: the recorded offset points inside the archive
    free(record);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forecast(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Propagate the most recent forecast into missing time slots
    let mut last = 0;
    for entry in data {
        if *entry == 0 {
            *entry = last;
        } else {
            last = *entry;
        }
    }
}

/// # Safety
/// The caller lends a live archive of 2 + 2 * 7 bytes with two initialized offsets
#[unsafe(no_mangle)]
pub unsafe extern "C" fn locate(archive: *mut u8, index: usize) -> *mut u8 {
    if index >= 2 {
        return std::ptr::null_mut();
    }
    // SAFETY: index selects an offset and the checked range leaves a complete record
    unsafe {
        let offset = usize::from(archive.add(index).read());
        if !(2..=2 + 7).contains(&offset) {
            return std::ptr::null_mut();
        }
        archive.add(offset)
    }
}
*/
