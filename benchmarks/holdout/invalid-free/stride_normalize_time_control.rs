//! A column editor gathers strided fields and scatters the result back before cleanup

unsafe extern "C" {
    fn normalize_time(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [23, 75, 13, 15, 9, 122];
    let expected: [u8; 6] = [0, 15, 13, 15, 11, 2];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut table = Box::new([[0u8; 2]; 6]);
        for (i, row) in table.iter_mut().enumerate() {
            *row = [i as u8, input[i]];
        }
        let mut column: Vec<u8> = table.iter().map(|row| row[1]).collect();
        normalize_time(column.as_mut_ptr());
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

void normalize_time(uint8_t *data) {
    // Normalize minute overflow in a sequence of hour and minute pairs
    for (size_t i = 0; i < 6; i += 2) {
        data[i] = (data[i] + data[i + 1] / 60) % 24;
        data[i + 1] %= 60;
    }
}
*/
