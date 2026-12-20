//! The collector reuses the output slots with ready bits from the previous batch

use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

unsafe extern "C" {
    fn latency_quartile(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [6, 12, 4, 9, 10, 13, 7, 8],
    [3, 2, 3, 4, 3, 3, 8, 3],
    [1, 19, 4, 16, 20, 18, 9, 13],
    [7, 6, 5, 4, 3, 2, 1, 0],
];

static READY: AtomicUsize = AtomicUsize::new(0);
static mut SLOTS: [i32; 4] = [0; 4];

fn publish(start: usize) {
    for index in (start..4).step_by(2) {
        // The publishers write disjoint slots that the collector can read too early
        unsafe { latency_quartile(BLOCKS[index].as_ptr(), &raw mut SLOTS[index]) };
        READY.fetch_or(1 << index, Ordering::AcqRel);
    }
}

fn main() {
    publish(0);
    publish(1);
    let previous = READY.swap(0, Ordering::AcqRel);

    let even = thread::spawn(|| publish(0));
    let odd = thread::spawn(|| publish(1));
    // INTENTIONAL UB: the saved mask covers no writes in the current batch
    for i in 0..4 {
        if previous & (1 << i) != 0 {
            std::hint::black_box(unsafe { SLOTS[i] });
        }
    }
    even.join().expect("even publisher failed");
    odd.join().expect("odd publisher failed");
}

// C code
/*
#include <stdint.h>

// Select the sixth smallest of eight latencies for the nearest-rank upper quartile
// Each input is a byte, so all intermediates fit in int32_t
void latency_quartile(const int32_t *x, int32_t *out) {
    int32_t ranked[8];
    // Insert each latency into the sorted prefix
    for (int i = 0; i < 8; ++i) {
        int j = i;
        while (j > 0 && ranked[j - 1] > x[i]) {
            ranked[j] = ranked[j - 1];
            --j;
        }
        ranked[j] = x[i];
    }
    *out = ranked[5];
}
*/
