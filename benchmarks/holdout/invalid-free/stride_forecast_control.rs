//! A column editor gathers strided fields and scatters the result back before cleanup

unsafe extern "C" {
    fn forecast(base: *mut u8);
}

fn main() {
    let input: [u8; 7] = [4, 0, 0, 7, 0, 1, 0];
    let expected: [u8; 7] = [4, 4, 4, 7, 7, 1, 1];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let mut table = Box::new([[0u8; 2]; 7]);
        for (i, row) in table.iter_mut().enumerate() {
            *row = [i as u8, input[i]];
        }
        let mut column: Vec<u8> = table.iter().map(|row| row[1]).collect();
        forecast(column.as_mut_ptr());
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
