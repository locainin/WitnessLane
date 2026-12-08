use std::sync::Mutex;
use std::thread;

static DATA: Mutex<u32> = Mutex::new(10);

fn main() {
    let h = thread::spawn(|| {
        let mut g = DATA.lock().unwrap();
        *g = 20;
        panic!("intentional panic while holding mutex");
    });
    let _ = h.join();
    let mut g = DATA.lock().unwrap_or_else(|e| e.into_inner());
    *g += 1;
    assert_eq!(*g, 21);
}
