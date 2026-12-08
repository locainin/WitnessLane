// Rust dyn Locker trait object deadlocks against a C FFI pthread mutex implementation
use std::sync::{Arc, Barrier, Mutex};
use std::thread;

unsafe extern "C" {
    fn c_mutex_lock();
    fn c_mutex_unlock();
}

trait Locker: Send + Sync {
    fn lock_with(&self, other: &dyn Locker, bar: &Barrier);
    fn touch(&self);
}

struct RustHolder(Mutex<u32>);

impl Locker for RustHolder {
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

struct CHolder;

impl Locker for CHolder {
    fn lock_with(&self, other: &dyn Locker, bar: &Barrier) {
        unsafe { c_mutex_lock() };
        bar.wait();
        other.touch();
        unsafe { c_mutex_unlock() };
    }
    fn touch(&self) {
        unsafe {
            c_mutex_lock();
            c_mutex_unlock();
        }
    }
}

fn main() {
    let a: Arc<dyn Locker> = Arc::new(RustHolder(Mutex::new(0)));
    let b: Arc<dyn Locker> = Arc::new(CHolder);
    let bar = Arc::new(Barrier::new(2));

    let (a2, b2, bar2) = (Arc::clone(&a), Arc::clone(&b), Arc::clone(&bar));
    let t = thread::spawn(move || b2.lock_with(a2.as_ref(), &bar2));
    a.lock_with(b.as_ref(), &bar);
    t.join().unwrap();
}

/*
#include <pthread.h>

static pthread_mutex_t c_lock = PTHREAD_MUTEX_INITIALIZER;

void c_mutex_lock(void) {
    pthread_mutex_lock(&c_lock);
}

void c_mutex_unlock(void) {
    pthread_mutex_unlock(&c_lock);
}
*/
