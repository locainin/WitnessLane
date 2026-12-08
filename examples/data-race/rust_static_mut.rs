// Rust static mut raced concurrently by Rust main and a C FFI worker
use std::ptr;
use std::sync::Barrier;
use std::thread;

static BAR: Barrier = Barrier::new(2);
static mut COUNTER: u64 = 0;

unsafe extern "C" {
    fn c_bump_counter(slot: *mut u64);
}

fn main() {
    let h = thread::spawn(|| {
        BAR.wait();
        unsafe { c_bump_counter(ptr::addr_of_mut!(COUNTER)) };
    });
    BAR.wait();
    let mut sum = 0_u64;
    for _ in 0..64 {
        sum = sum.wrapping_add(unsafe { ptr::addr_of!(COUNTER).read_volatile() });
    }
    h.join().unwrap();
    println!("sum={sum}");
}

/*
#include <stdint.h>

void c_bump_counter(uint64_t *slot) {
    if (!slot) return;
    volatile uint64_t *p = slot;
    for (uint64_t i = 0; i < 64; ++i) {
        *p = i + 1U;
    }
}
*/
