//! The archive reader assumes the directory lookup returns an independently owned record

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn forecast(base: *mut u8);
    fn locate(archive: *mut u8, index: usize) -> *mut u8;
}

fn main() {
    let input: [u8; 7] = [4, 0, 0, 7, 0, 1, 0];
    let expected: [u8; 7] = [4, 4, 4, 7, 7, 1, 1];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let archive = malloc(2 + 2 * 7).cast::<u8>();
        assert!(!archive.is_null());
        archive.write(2);
        archive.add(1).write(2 + 7);
        archive.add(2).write_bytes(0xa5, 7);
        input.as_ptr().copy_to_nonoverlapping(archive.add(2 + 7), 7);
        let record = locate(archive, 1);
        assert_eq!(record, archive.add(2 + 7));
        forecast(record);
        assert_eq!(record.cast::<[u8; 7]>().read(), expected);
        for i in 0..7 {
            assert_eq!(archive.add(2 + i).read(), 0xa5);
        }
        // INTENTIONAL UB: the recorded offset points inside the archive
        free(record.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void forecast(uint8_t *data) {
    // Propagate the most recent forecast into missing time slots
    uint8_t last = 0;
    for (size_t i = 0; i < 7; ++i) {
        if (data[i])
            last = data[i];
        else
            data[i] = last;
    }
}

uint8_t *locate(uint8_t *archive, size_t index) {
    if (index >= 2) return NULL;
    size_t offset = archive[index];
    if (offset < 2 || offset > 2 + 7) return NULL;
    return archive + offset;
}
*/
