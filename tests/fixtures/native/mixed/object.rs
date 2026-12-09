// Exercise one shared object across Rust and C
// Pass a pointer and callback through the boundary
// Produce observed values for native recording tests
use std::ptr::addr_of_mut;

static mut RESERVE: u32 = 4;

unsafe extern "C" {
    fn bridge_step(address: *mut u32, callback: extern "C" fn(u32) -> u32) -> u32;
}

#[unsafe(no_mangle)]
pub extern "C" fn host_adjust(value: u32) -> u32 {
    value + 3
}

fn main() {
    unsafe {
        let address = addr_of_mut!(RESERVE);
        let before = RESERVE;
        RESERVE = before + 1;
        let first = bridge_step(address, host_adjust);
        let second = bridge_step(address, host_adjust);
        let final_value = RESERVE;
        println!("before={before} first={first} second={second} final={final_value}");
        assert!(before == 4 && first == 5 && second == 8 && final_value == 11);
    }
}

/*
#include <stdint.h>

uint32_t bridge_step(uint32_t *address, uint32_t (*callback)(uint32_t)) {
    uint32_t observed = *address;
    uint32_t updated = callback(observed);
    *address = updated;
    return observed;
}
*/
