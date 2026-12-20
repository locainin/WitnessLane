//! The reader caches a borrowed palette entry across replacement of the published version

unsafe extern "C" {
    fn palette(base: *mut u8);
}

fn main() {
    let input: [u8; 7] = [3, 1, 0, 1, 2, 0, 2];
    let expected: [u8; 7] = [250, 60, 20, 60, 140, 20, 140];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let mut published = std::rc::Rc::new(input);
        let reader = published.as_ptr().add(2);
        let mut draft = *published;
        palette(draft.as_mut_ptr());
        published = std::rc::Rc::new(draft);
        assert_eq!(*published, expected);
        // INTENTIONAL UB: replacing the last strong reference retires the old palette
        std::hint::black_box(reader.read());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void palette(uint8_t *data) {
    // Resolve indexed colors through a brightness palette
    const uint8_t colors[] = {20, 60, 140, 250};
    for (size_t i = 0; i < 7; ++i) {
        if (data[i] >= sizeof colors) abort();
        data[i] = colors[data[i]];
    }
}
*/
