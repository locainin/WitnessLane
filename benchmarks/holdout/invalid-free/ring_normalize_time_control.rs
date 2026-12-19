//! Only a wrapped ring record requires a separate allocation for contiguous editing

unsafe extern "C" {
    fn normalize_time(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [23, 75, 13, 15, 9, 122];
    let expected: [u8; 6] = [0, 15, 13, 15, 11, 2];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let capacity = 6 + 2;
        let mut ring = vec![0u8; capacity];
        for start in [1, 6] {
            for i in 0..6 {
                ring[(start + i) % capacity] = input[i];
            }
            if start + 6 > capacity {
                let mut record = Box::new([0u8; 6]);
                for i in 0..6 {
                    record[i] = ring[(start + i) % capacity];
                }
                normalize_time(record.as_mut_ptr());
                for i in 0..6 {
                    ring[(start + i) % capacity] = record[i];
                }
            } else {
                normalize_time(ring[start..start + 6].as_mut_ptr());
            }
            for i in 0..6 {
                assert_eq!(ring[(start + i) % capacity], expected[i]);
            }
        }
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void normalize_time(uint8_t *data) {
    // Normalize minute overflow in a sequence of hour and minute pairs
    for (size_t i = 0; i < 6; i += 2) {
        data[i] = (data[i] + data[i + 1] / 60) % 24;
        data[i + 1] %= 60;
    }
}
*/
