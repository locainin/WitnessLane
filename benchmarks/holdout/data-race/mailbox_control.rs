//! A condition variable guards delivery, and the receiver owns the message until it replies

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn acknowledge(value: *mut u32);
}

fn main() {
    let mailbox = Mutex::new(None::<u32>);
    let delivered = Condvar::new();
    thread::scope(|scope| {
        let receiver = scope.spawn(|| {
            let guard = mailbox.lock().expect("mailbox poisoned");
            let mut message = delivered
                .wait_while(guard, |slot| slot.is_none())
                .expect("mailbox poisoned");
            let value = message.as_mut().expect("message available");
            // SAFETY: the receiver keeps the lock while C updates the contained value
            unsafe { acknowledge(value) };
        });
        *mailbox.lock().expect("mailbox poisoned") = Some(17);
        delivered.notify_one();
        receiver.join().expect("receiver failed");
    });
    assert_eq!(mailbox.into_inner().expect("mailbox poisoned"), Some(35));
}

// C code
/*
#include <stdint.h>

void acknowledge(uint32_t *value) {
    *value = *value * 2 + 1;
}
*/
