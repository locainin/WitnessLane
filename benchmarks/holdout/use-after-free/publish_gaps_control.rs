//! A writer edits a private copy and keeps the published version intact for a reader

unsafe extern "C" {
    fn gaps(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [15, 0, 23, 17, 0, 9, 0, 41];
    let expected: [u8; 8] = [15, 19, 23, 17, 13, 9, 25, 41];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let mut published = std::rc::Rc::new(input);
        let reader = published.clone();
        gaps(std::rc::Rc::make_mut(&mut published).as_mut_ptr());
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

void gaps(uint8_t *data) {
    // Interpolate isolated missing readings between known neighbors
    for (size_t i = 1; i < 8 - 1; ++i)
        if (!data[i]) data[i] = (data[i - 1] + data[i + 1]) / 2;
}
*/
