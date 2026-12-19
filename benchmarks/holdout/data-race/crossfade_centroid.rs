//! The workers align their start times but blend across the seam before both halves are ready

use std::sync::Barrier;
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

static mut SAMPLES: [i32; 4] = [0; 4];

fn blend(start: usize, phase: &Barrier) {
    phase.wait();
    for i in start..start + 2 {
        // Writers own separate halves but a reader can cross the seam
        unsafe { centroid(BLOCKS[i].as_ptr(), &raw mut SAMPLES[i]) };
    }
    for i in start..start + 2 {
        // INTENTIONAL UB: the neighbor at the seam belongs to the other worker
        let (current, next) = unsafe { (SAMPLES[i], SAMPLES[(i + 1) % 4]) };
        let value = (3 * i64::from(current) + i64::from(next)) / 4;
        std::hint::black_box(value);
    }
}

fn main() {
    let phase = Barrier::new(2);
    thread::scope(|scope| {
        let worker = scope.spawn(|| blend(0, &phase));
        blend(2, &phase);
        worker.join().expect("blend failed");
    });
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
