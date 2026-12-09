// Exercises one synchronized value across a Rust entry and C callback
// Holds the same guard while either thread updates the value
// Leaves a fixed result for the observed and unobserved builds

use std::sync::Mutex;
use std::thread;

static SHARED: Mutex<u32> = Mutex::new(0);

unsafe extern "C" {
    fn add_from_c(value: *mut u32);
}

fn main() {
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let mut value = SHARED.lock().expect("worker lock");
            *value += 1;
        });
        {
            let mut value = SHARED.lock().expect("main lock");
            // The guard stays held while C accesses this live value
            unsafe { add_from_c(&raw mut *value) };
        }
        worker.join().expect("worker complete");
    });
    let result = *SHARED.lock().expect("final lock");
    println!("final={result}");
    assert_eq!(result, 11);
}

/* C
#include <stdint.h>

void add_from_c(uint32_t *value) {
    uint32_t before = *value;
    *value = before + 10;
}
END C */
