//! Only the last of three independent claims releases the shared result

unsafe extern "C" {
    fn receipt(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [2, 23, 5, 4, 0, 19];
    let expected: [u8; 6] = [2, 46, 5, 20, 0, 0];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut record = std::rc::Rc::new(input);
        let unique = std::rc::Rc::get_mut(&mut record).unwrap();
        receipt(unique.as_mut_ptr());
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

void receipt(uint8_t *data) {
    // Compute line totals from quantity and unit price
    for (size_t i = 0; i < 6; i += 2)
        data[i + 1] *= data[i];
}
*/
