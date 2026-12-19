//! The factory reclaims its own allocation after lending it to a foreign editor

unsafe extern "C" {

    fn uppercase(base: *mut u8);
    fn create_record() -> *mut u8;
    fn destroy_record(record: *mut u8);
}

fn main() {
    let input: [u8; 6] = [97, 98, 47, 88, 55, 122];
    let expected: [u8; 6] = [65, 66, 47, 88, 55, 90];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let record = create_record();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 6);
        uppercase(record);
        assert_eq!(record.cast::<[u8; 6]>().read(), expected);
        destroy_record(record);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void uppercase(uint8_t *data) {
    // Normalize lowercase letters while preserving digits and separators
    for (size_t i = 0; i < 6; ++i)
        if (data[i] >= 'a' && data[i] <= 'z') data[i] -= 'a' - 'A';
}

uint8_t *create_record(void) { return malloc(6); }
void destroy_record(uint8_t *record) { free(record); }
*/
