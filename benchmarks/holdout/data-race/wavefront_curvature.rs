//! The east path starts before the parent has initialized the shared origin

use std::thread;

unsafe extern "C" {
    fn curvature(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

static mut ORIGIN: i32 = 0;

fn weight(index: usize) -> i32 {
    let mut value = 0;
    // SAFETY: the input is immutable and the output belongs to this worker
    unsafe { curvature(BLOCKS[index].as_ptr(), &mut value) };
    value
}

fn main() {
    let path = thread::spawn(|| {
        let east = weight(1);
        // INTENTIONAL UB: starting the worker before computing the origin leaves this read unordered
        i64::from(east) + i64::from(unsafe { ORIGIN })
    });
    // The south path observes the new origin in program order
    unsafe { curvature(BLOCKS[0].as_ptr(), &raw mut ORIGIN) };
    let south = weight(2) + unsafe { ORIGIN };
    let east = path.join().expect("path failed");
    std::hint::black_box(i64::from(weight(3)) + east.max(i64::from(south)));
}

// C code
/*
#include <stdint.h>

// Find the strongest absolute response of the three-tap second difference filter
// Each input is between -9 and 9, so all intermediates fit in int32_t
void curvature(const int32_t *x, int32_t *out) {
    int32_t peak = 0;
    for (int i = 1; i < 7; ++i) {
        int32_t edge = x[i - 1] - 2 * x[i] + x[i + 1];
        int32_t strength = edge < 0 ? -edge : edge;
        if (strength > peak) peak = strength;
    }
    *out = peak;
}
*/
