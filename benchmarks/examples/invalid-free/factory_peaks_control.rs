//! The factory reclaims its own allocation after lending it to a foreign editor

unsafe extern "C" {

    fn peaks(base: *mut u8);
    fn create_record() -> *mut u8;
    fn destroy_record(record: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 7, 2, 4, 4, 1, 6, 0];
    let expected: [u8; 8] = [0, 1, 0, 0, 0, 0, 1, 0];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let record = create_record();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 8);
        peaks(record);
        assert_eq!(record.cast::<[u8; 8]>().read(), expected);
        destroy_record(record);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void peaks(uint8_t *data) {
    // Mark strict local maxima, excluding the endpoints
    uint8_t previous = data[0];
    data[0] = 0;
    for (size_t i = 1; i < 8 - 1; ++i) {
        uint8_t current = data[i];
        data[i] = current > previous && current > data[i + 1];
        previous = current;
    }
    data[8 - 1] = 0;
}

uint8_t *create_record(void) { return malloc(8); }
void destroy_record(uint8_t *record) { free(record); }
*/
