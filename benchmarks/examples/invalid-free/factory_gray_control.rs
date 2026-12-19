//! The factory reclaims its own allocation after lending it to a foreign editor

unsafe extern "C" {

    fn gray(base: *mut u8);
    fn create_record() -> *mut u8;
    fn destroy_record(record: *mut u8);
}

fn main() {
    let input: [u8; 6] = [30, 60, 90, 210, 120, 60];
    let expected: [u8; 6] = [60, 60, 60, 130, 130, 130];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let record = create_record();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 6);
        gray(record);
        assert_eq!(record.cast::<[u8; 6]>().read(), expected);
        destroy_record(record);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gray(uint8_t *data) {
    // Replace each RGB pixel with its mean intensity in all channels
    for (size_t i = 0; i < 6; i += 3) {
        unsigned mean = (data[i] + data[i + 1] + data[i + 2]) / 3;
        memset(data + i, (int)mean, 3);
    }
}

uint8_t *create_record(void) { return malloc(6); }
void destroy_record(uint8_t *record) { free(record); }
*/
