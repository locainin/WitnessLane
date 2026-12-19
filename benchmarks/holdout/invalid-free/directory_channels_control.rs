//! An offset table locates the editable record inside a single heap archive

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn channels(base: *mut u8);
    fn locate(archive: *mut u8, index: usize) -> *mut u8;
}

fn main() {
    let input: [u8; 6] = [1, 10, 2, 20, 3, 30];
    let expected: [u8; 6] = [1, 2, 3, 10, 20, 30];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let archive = malloc(2 + 2 * 6).cast::<u8>();
        assert!(!archive.is_null());
        archive.write(2);
        archive.add(1).write(2 + 6);
        archive.add(2).write_bytes(0xa5, 6);
        input.as_ptr().copy_to_nonoverlapping(archive.add(2 + 6), 6);
        let record = locate(archive, 1);
        assert_eq!(record, archive.add(2 + 6));
        channels(record);
        assert_eq!(record.cast::<[u8; 6]>().read(), expected);
        for i in 0..6 {
            assert_eq!(archive.add(2 + i).read(), 0xa5);
        }
        free(archive.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void channels(uint8_t *data) {
    // Separate interleaved stereo samples into left and right planes
    uint8_t stereo[6];
    memcpy(stereo, data, 6);
    for (size_t i = 0; i < 6 / 2; ++i) {
        data[i] = stereo[2 * i];
        data[6 / 2 + i] = stereo[2 * i + 1];
    }
}

uint8_t *locate(uint8_t *archive, size_t index) {
    if (index >= 2) return NULL;
    size_t offset = archive[index];
    if (offset < 2 || offset > 2 + 6) return NULL;
    return archive + offset;
}
*/
