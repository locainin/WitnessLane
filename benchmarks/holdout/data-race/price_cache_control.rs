//! OnceLock publishes a table populated by C to both shoppers

use std::sync::OnceLock;
use std::thread;

static PRICES: OnceLock<[u16; 2]> = OnceLock::new();

unsafe extern "C" {
    fn load_prices(table: *mut u16);
}

fn subtotal(quantity: u32) -> u32 {
    let prices = PRICES.get_or_init(|| {
        let mut table = [0; 2];
        // SAFETY: C fills this private pair and retains no pointer after the call
        unsafe { load_prices(table.as_mut_ptr()) };
        table
    });
    quantity * u32::from(prices[0]) + u32::from(prices[1])
}

fn main() {
    let shopper = thread::spawn(|| subtotal(5));
    let local = subtotal(2);
    let other = shopper.join().expect("shopping failed");
    assert_eq!((local, other), (190, 460));
}

// C code
/*
#include <stdint.h>

void load_prices(uint16_t *table) {
    table[0] = 90;
    table[1] = 10;
}
*/
