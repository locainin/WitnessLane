//! A shared guard protects the counter while the other thread updates it through C

use std::sync::RwLock;
use std::thread;

unsafe extern "C" {
    fn advance(value: *mut u32);
}

fn main() {
    let count = RwLock::new(0_u32);
    thread::scope(|scope| {
        let child = scope.spawn(|| *count.read().expect("read lock"));
        {
            let mut guard = count.write().expect("write lock");
            // SAFETY: the write guard grants C exclusive access to the counter
            unsafe { advance(&mut *guard) };
        }
        assert!(child.join().expect("reader") <= 1);
    });
    assert_eq!(count.into_inner().expect("counter"), 1);
}

// C code
/*
#include <stdint.h>
void advance(uint32_t *value) { ++*value; }
*/
