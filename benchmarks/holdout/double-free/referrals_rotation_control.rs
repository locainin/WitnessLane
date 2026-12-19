//! Only the last of three independent claims releases the shared result

unsafe extern "C" {
    fn rotation(base: *mut u8);
}

fn main() {
    let input: [u8; 5] = [4, 9, 1, 8, 2];
    let expected: [u8; 5] = [9, 1, 8, 2, 4];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        let mut record = std::rc::Rc::new(input);
        let unique = std::rc::Rc::get_mut(&mut record).unwrap();
        rotation(unique.as_mut_ptr());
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

void rotation(uint8_t *data) {
    // Advance the duty roster by one shift
    uint8_t first = data[0];
    memmove(data, data + 1, 5 - 1);
    data[5 - 1] = first;
}
*/
