use std::sync::{Arc, Barrier, Mutex};
use std::thread;

trait Locker: Send + Sync {
    fn lock_with(&self, other: &dyn Locker, bar: &Barrier);
    fn touch(&self);
}

struct Holder(Mutex<u32>);

impl Locker for Holder {
    fn lock_with(&self, other: &dyn Locker, bar: &Barrier) {
        let _g = self.0.lock().unwrap();
        bar.wait();
        other.touch();
    }
    fn touch(&self) {
        let mut g = self.0.lock().unwrap();
        *g += 1;
    }
}

fn main() {
    let a: Arc<dyn Locker> = Arc::new(Holder(Mutex::new(0)));
    let b: Arc<dyn Locker> = Arc::new(Holder(Mutex::new(0)));
    let bar = Arc::new(Barrier::new(2));

    let (a2, b2, bar2) = (Arc::clone(&a), Arc::clone(&b), Arc::clone(&bar));
    let t = thread::spawn(move || b2.lock_with(a2.as_ref(), &bar2));
    a.lock_with(b.as_ref(), &bar);
    t.join().unwrap();
}
