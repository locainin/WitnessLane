//! Only a wrapped ring record requires a separate allocation for contiguous editing

unsafe extern "C" {
    fn forecast(base: *mut u8);
}

fn main() {
    let input: [u8; 7] = [4, 0, 0, 7, 0, 1, 0];
    let expected: [u8; 7] = [4, 4, 4, 7, 7, 1, 1];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let capacity = 7 + 2;
        let mut ring = vec![0u8; capacity];
        for start in [1, 7] {
            for i in 0..7 {
                ring[(start + i) % capacity] = input[i];
            }
            if start + 7 > capacity {
                let mut record = Box::new([0u8; 7]);
                for i in 0..7 {
                    record[i] = ring[(start + i) % capacity];
                }
                forecast(record.as_mut_ptr());
                for i in 0..7 {
                    ring[(start + i) % capacity] = record[i];
                }
            } else {
                forecast(ring[start..start + 7].as_mut_ptr());
            }
            for i in 0..7 {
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
*/
