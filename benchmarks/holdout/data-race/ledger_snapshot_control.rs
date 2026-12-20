//! Both readers share a consistent snapshot because C transfers under one write guard

use std::sync::RwLock;
use std::thread;

unsafe extern "C" {
    fn transfer(accounts: *mut u32);
}

fn total(ledger: &RwLock<[u32; 2]>) -> u32 {
    let balances = ledger.read().expect("ledger poisoned");
    balances[0] + balances[1]
}

fn main() {
    let ledger = RwLock::new([75, 45]);
    thread::scope(|scope| {
        let first = scope.spawn(|| total(&ledger));
        let second = scope.spawn(|| total(&ledger));
        {
            let mut balances = ledger.write().expect("ledger poisoned");
            // SAFETY: the write guard gives C exclusive access to both initialized entries
            unsafe { transfer(balances.as_mut_ptr()) };
        }
        let a = first.join().expect("first audit failed");
        let b = second.join().expect("second audit failed");
        assert_eq!((a, b), (120, 120));
    });
    assert_eq!(ledger.into_inner().expect("ledger poisoned"), [55, 65]);
}

// C code
/*
#include <stdint.h>

void transfer(uint32_t *accounts) {
    accounts[0] -= 20;
    accounts[1] += 20;
}
*/
