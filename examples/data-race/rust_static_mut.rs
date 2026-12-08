use std::ptr;
use std::sync::Barrier;
use std::thread;

static BAR: Barrier = Barrier::new(2);
static mut COUNTER: u64 = 0;

fn main() {
    let h = thread::spawn(|| {
        BAR.wait();
        for i in 0..32_u64 {
            unsafe { ptr::addr_of_mut!(COUNTER).write_volatile(i); }
        }
    });
    BAR.wait();
    let mut sum = 0_u64;
    for _ in 0..32 {
        sum = sum.wrapping_add(unsafe { ptr::addr_of!(COUNTER).read_volatile() });
    }
    h.join().unwrap();
    println!("sum={sum}");
}
