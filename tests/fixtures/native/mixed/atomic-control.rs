// Defines the Rust host for a protected completion counter
// Runs a C callback alongside a Rust worker
// Checks that both atomic increments are counted

//! The two workers each reserve one completion with an atomic increment.
use std::sync::Barrier;
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;
static COMPLETED: AtomicU32 = AtomicU32::new(0);
static SNAPSHOTS: Barrier = Barrier::new(2);
// ABI: C only calls these valid C-ABI callbacks; it retains no pointers.
unsafe extern "C" {
    safe fn mx_lost_increment(
        read: extern "C" fn() -> u32,
        write: extern "C" fn(u32),
        meet: extern "C" fn(),
    );
}
extern "C" fn read_count() -> u32 {
    COMPLETED.fetch_add(1, Ordering::SeqCst)
}
extern "C" fn write_count(_value: u32) {}
extern "C" fn meet() {
    SNAPSHOTS.wait();
}
fn main() {
    thread::scope(|scope| {
        scope.spawn(|| mx_lost_increment(read_count, write_count, meet));
        let previous = read_count();
        meet();
        write_count(previous.wrapping_add(1));
    });
    let actual = COMPLETED.load(Ordering::SeqCst);
    assert_eq!(actual, 2, "lost completion: recorded {actual} jobs");
}

/* C
#include <stdint.h>
void mx_lost_increment(uint32_t (*read)(void), void (*write)(uint32_t),
                       void (*meet)(void)) {
    uint32_t previous = read();
    meet();
    write(previous + 1);
}
END C */
