//! A column editor gathers strided fields and scatters the result back before cleanup

unsafe extern "C" {
    fn channels(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [1, 10, 2, 20, 3, 30];
    let expected: [u8; 6] = [1, 2, 3, 10, 20, 30];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut table = Box::new([[0u8; 2]; 6]);
        for (i, row) in table.iter_mut().enumerate() {
            *row = [i as u8, input[i]];
        }
        let mut column: Vec<u8> = table.iter().map(|row| row[1]).collect();
        channels(column.as_mut_ptr());
        for (row, value) in table.iter_mut().zip(column) {
            row[1] = value;
        }
        for (i, row) in table.iter().enumerate() {
            assert_eq!(*row, [i as u8, expected[i]]);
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
