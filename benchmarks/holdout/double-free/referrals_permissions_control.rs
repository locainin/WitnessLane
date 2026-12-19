//! Only the last of three independent claims releases the shared result

unsafe extern "C" {
    fn permissions(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [0, 1, 6, 127, 255, 64];
    let expected: [u8; 6] = [0, 1, 2, 7, 8, 1];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut record = std::rc::Rc::new(input);
        let unique = std::rc::Rc::get_mut(&mut record).unwrap();
        permissions(unique.as_mut_ptr());
        let readers = [record.clone(), record.clone(), record];
        for (i, reader) in readers.into_iter().enumerate() {
            assert_eq!(std::rc::Rc::strong_count(&reader), 3 - i);
            assert_eq!(*reader, expected);
            drop(reader);
        }
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void permissions(uint8_t *data) {
    // Count enabled permission bits per record
    for (size_t i = 0; i < 6; ++i) {
        uint8_t mask = data[i];
        data[i] = 0;
        while (mask) {
            mask &= mask - 1;
            ++data[i];
        }
    }
}
*/
