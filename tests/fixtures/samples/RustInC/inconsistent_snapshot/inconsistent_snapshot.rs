// Demonstrates a snapshot assembled from separate account reads
// A transfer can occur between the two recorded observations
// The final assertion checks the combined balance

//! C combines two independently locked Rust reads into a false snapshot.
use std::sync::{Barrier, Mutex};
use std::thread;
struct Balances {
    checking: u32,
    savings: u32,
}
static ACCOUNT: Mutex<Balances> = Mutex::new(Balances {
    checking: 100,
    savings: 0,
});
static TRANSFER: Barrier = Barrier::new(2);
// ABI: C uses matching callbacks synchronously without retaining them.
unsafe extern "C" {
    safe fn mx_snapshot_read(
        first: extern "C" fn() -> u32,
        second: extern "C" fn() -> u32,
        meet: extern "C" fn(),
    ) -> u32;
}
extern "C" fn checking_balance() -> u32 {
    ACCOUNT.lock().expect("account lock poisoned").checking
}
extern "C" fn savings_balance() -> u32 {
    ACCOUNT.lock().expect("account lock poisoned").savings
}
extern "C" fn meet() {
    TRANSFER.wait();
}
fn main() {
    let total = thread::scope(|scope| {
        scope.spawn(|| {
            meet();
            {
                let mut funds = ACCOUNT.lock().expect("account lock poisoned");
                funds.checking = 0;
                funds.savings = 100;
            }
            meet();
        });
        mx_snapshot_read(checking_balance, savings_balance, meet)
    });
    assert_eq!(total, 100, "inconsistent snapshot: observed {total}");
}

/* C
#include <stdint.h>
uint32_t mx_snapshot_read(uint32_t (*first)(void), uint32_t (*second)(void),
                          void (*meet)(void)) {
    uint32_t before = first();
    meet();
    meet();
    return before + second();
}
END C */
