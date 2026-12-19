//! Concurrent paths across a two by two tile meet at the maximum-weight terminal cell

use std::thread;

unsafe extern "C" {
    fn centroid(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { centroid(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [397, 697, 747, 1059]);
}

fn extend(origin: &i32, index: usize, out: &mut i32) {
    measure(&BLOCKS[index], out);
    *out += origin;
}

fn main() {
    let mut actual = [0; 4];
    let [origin, east, south, end] = &mut actual;
    measure(&BLOCKS[0], origin);
    // Both paths borrow the origin immutably and update disjoint intermediate cells
    thread::scope(|scope| {
        let path = scope.spawn(|| extend(origin, 1, east));
        extend(origin, 2, south);
        path.join().expect("path failed");
    });
    measure(&BLOCKS[3], end);
    *end += (*east).max(*south);
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Locate the amplitude centroid in hundredths of a sample
// Each input is between -9 and 9, so all intermediates fit in int32_t
void centroid(const int32_t *x, int32_t *out) {
    int32_t moment = 0, mass = 0;
    for (int i = 0; i < 8; ++i) {
        int32_t weight = x[i] < 0 ? -x[i] : x[i];
        mass += weight;
        moment += weight * i;
    }
    *out = mass ? moment * 100 / mass : 0;
}
*/
