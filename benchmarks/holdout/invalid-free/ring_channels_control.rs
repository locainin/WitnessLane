//! Only a wrapped ring record requires a separate allocation for contiguous editing

unsafe extern "C" {
    fn channels(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [1, 10, 2, 20, 3, 30];
    let expected: [u8; 6] = [1, 2, 3, 10, 20, 30];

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
                channels(record.as_mut_ptr());
                for i in 0..6 {
                    ring[(start + i) % capacity] = record[i];
                }
            } else {
                channels(ring[start..start + 6].as_mut_ptr());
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

void channels(uint8_t *data) {
    // Separate interleaved stereo samples into left and right planes
    uint8_t stereo[6];
    memcpy(stereo, data, 6);
    for (size_t i = 0; i < 6 / 2; ++i) {
        data[i] = stereo[2 * i];
        data[6 / 2 + i] = stereo[2 * i + 1];
    }
}
*/
