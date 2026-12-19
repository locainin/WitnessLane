//! INTENTIONAL UB: the worker can read the reply while the parent updates it

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    static mut MESSAGE: i32;
    safe fn reply();
}

fn main() {
    let turn = Barrier::new(2);
    thread::scope(|scope| {
        let request = scope.spawn(|| {
            // Only the worker can touch the slot before the first wait
            unsafe { (&raw mut MESSAGE).write_volatile(18) };
            turn.wait();
            let _ = unsafe { (&raw const MESSAGE).read_volatile() };
            turn.wait();
        });
        turn.wait();
        reply();
        turn.wait();
        request.join().expect("request failed");
    });
}

// C code
/*
#include <stdint.h>

int32_t MESSAGE;
void reply(void) {
    MESSAGE *= 2;
}
*/
