// Demonstrates a snapshot split across separate atomic reads
// C reads Rust state around a coordinated update
// The final assertion checks whether the combined state is valid

// Separate atomic reads can combine values from two different snapshots
use std::sync::Barrier;
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;

static STOCK: AtomicU32 = AtomicU32::new(12);
static CREDIT: AtomicU32 = AtomicU32::new(0);
static CHANGE: Barrier = Barrier::new(2);

unsafe extern "C" {
    safe fn mix_snapshot(
        read_stock: extern "C" fn() -> u32,
        read_credit: extern "C" fn() -> u32,
        wait: extern "C" fn(),
    ) -> u32;
}

extern "C" fn read_stock() -> u32 {
    STOCK.load(Ordering::SeqCst)
}
extern "C" fn read_credit() -> u32 {
    CREDIT.load(Ordering::SeqCst)
}
extern "C" fn wait() {
    CHANGE.wait();
}

fn main() {
    let captured = thread::scope(|scope| {
        let reader = scope.spawn(|| mix_snapshot(read_stock, read_credit, wait));
        wait();
        STOCK.store(5, Ordering::SeqCst);
        CREDIT.store(9, Ordering::SeqCst);
        wait();
        reader.join().expect("snapshot reader failed")
    });
    println!("crossing={captured} expected=14");
    assert_eq!(captured, 14, "snapshot total");
}

/* C
#include <stdint.h>

uint32_t mix_snapshot(uint32_t (*read_stock)(void), uint32_t (*read_credit)(void),
                      void (*wait)(void)) {
    // The two components are sampled on opposite sides of the transfer
    uint32_t stock = read_stock();
    wait();
    wait();
    uint32_t credit = read_credit();
    return stock + credit;
}
END C */
