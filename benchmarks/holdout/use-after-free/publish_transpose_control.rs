//! A writer edits a private copy and keeps the published version intact for a reader

unsafe extern "C" {
    fn transpose(base: *mut u8);
}

fn main() {
    let input: [u8; 9] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let expected: [u8; 9] = [1, 4, 7, 2, 5, 8, 3, 6, 9];

    // SAFETY: the foreign update borrows one fully initialized 9-byte record exclusively
    unsafe {
        let mut published = std::rc::Rc::new(input);
        let reader = published.clone();
        transpose(std::rc::Rc::make_mut(&mut published).as_mut_ptr());
        assert_eq!(*reader, input);
        drop(reader);
        assert_eq!(*published, expected);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void transpose(uint8_t *data) {
    // Transpose the square tile across its main diagonal
    for (size_t i = 0; i < 3; ++i) {
        for (size_t j = 0; j < i; ++j) {
            uint8_t tmp = data[3 * i + j];
            data[3 * i + j] = data[3 * j + i];
            data[3 * j + i] = tmp;
        }
    }
}
*/
