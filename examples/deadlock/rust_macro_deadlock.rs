use std::sync::{Arc, Barrier, Mutex};
use std::thread;

macro_rules! grab {
    ($m:expr) => { $m.lock().unwrap() };
}

fn main() {
    let a = Arc::new(Mutex::new(1));
    let b = Arc::new(Mutex::new(2));
    let bar = Arc::new(Barrier::new(2));

    let (a2, b2, bar2) = (Arc::clone(&a), Arc::clone(&b), Arc::clone(&bar));
    let t = thread::spawn(move || {
        let _g1 = grab!(b2);
        bar2.wait();
        let _g2 = grab!(a2);
    });
    let _g1 = grab!(a);
    bar.wait();
    let _g2 = grab!(b);
    t.join().unwrap();
}
