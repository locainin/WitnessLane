//! The factory reclaims its own allocation after lending it to a foreign editor

unsafe extern "C" {

    fn decimal(base: *mut u8);
    fn create_record() -> *mut u8;
    fn destroy_record(record: *mut u8);
}

fn main() {
    let input: [u8; 6] = [21, 66, 144, 0, 0, 0];
    let expected: [u8; 6] = [1, 5, 4, 2, 9, 0];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let record = create_record();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 6);
        decimal(record);
        assert_eq!(record.cast::<[u8; 6]>().read(), expected);
        destroy_record(record);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void decimal(uint8_t *data) {
    // Unpack the decimal nibbles of each packed price into separate digits
    for (size_t i = 6 / 2; i > 0; --i) {
        uint8_t pair = data[i - 1];
        data[2 * i - 2] = pair >> 4;
        data[2 * i - 1] = pair & 15;
    }
}

uint8_t *create_record(void) { return malloc(6); }
void destroy_record(uint8_t *record) { free(record); }
*/
