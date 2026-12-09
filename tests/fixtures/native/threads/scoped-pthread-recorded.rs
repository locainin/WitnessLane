//! Three-party current wait cycle across pthread and Rust mutexes.
//! Target: x86_64 Linux glibc; compile in the WitnessLane debug profile.
//! C companion deliberately has no executable application code.
use std::cell::UnsafeCell;
use std::ffi::{c_int, c_void};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;

unsafe extern "C" {
    fn pthread_mutex_init(m: *mut c_void, attr: *const c_void) -> c_int;
    fn pthread_mutex_lock(m: *mut c_void) -> c_int;
    fn pthread_mutex_unlock(m: *mut c_void) -> c_int;
    fn pthread_mutex_destroy(m: *mut c_void) -> c_int;
}

#[cfg(not(all(target_arch = "x86_64", target_os = "linux", target_env = "gnu")))]
compile_error!("This fixture requires x86_64 Linux glibc");

#[repr(C, align(8))]
struct NativeStorage([u8; 40]);
struct NativeMutex(Box<UnsafeCell<NativeStorage>>);
// SAFETY: storage stays boxed; only pthread APIs access initialized storage.
// The wrapper is shared by reference and never destroyed while borrowed.
unsafe impl Sync for NativeMutex {}

impl NativeMutex {
    fn new() -> Self {
        let storage = Box::new(UnsafeCell::new(NativeStorage([0; 40])));
        let rc = unsafe { pthread_mutex_init(storage.get().cast(), std::ptr::null()) };
        assert_eq!(rc, 0);
        Self(storage)
    }
    fn lock(&self) {
        assert_eq!(unsafe { pthread_mutex_lock(self.0.get().cast()) }, 0);
    }
    fn unlock(&self) {
        assert_eq!(unsafe { pthread_mutex_unlock(self.0.get().cast()) }, 0);
    }
}
impl Drop for NativeMutex {
    fn drop(&mut self) {
        assert_eq!(unsafe { pthread_mutex_destroy(self.0.get().cast()) }, 0);
    }
}

static CATALOG: Mutex<u32> = Mutex::new(17);
static JOURNAL: Mutex<u32> = Mutex::new(29);
static AUDIT: Mutex<u32> = Mutex::new(0);
static READY: AtomicU32 = AtomicU32::new(0);

fn rendezvous(bit: u32) {
    READY.fetch_or(bit, Ordering::Release);
    // Sleep rather than generating a tight loop of recorded atomic accesses.
    while READY.load(Ordering::Acquire) != 7 {
        thread::sleep(std::time::Duration::from_millis(10));
    }
}

fn reconcile(native: &NativeMutex) {
    // Historical acquisition: native -> catalog. Both are released here.
    native.lock();
    {
        let mut catalog = CATALOG.lock().unwrap();
        *catalog += 1;
    }
    native.unlock();
}

fn main() {
    let native = NativeMutex::new();
    reconcile(&native);
    thread::scope(|scope| {
        let n = &native;
        let migration = scope.spawn(move || {
            // Extra ownership not belonging to the eventual cycle.
            let mut audit = AUDIT.lock().unwrap();
            *audit += 1;
            let mut catalog = CATALOG.lock().unwrap();
            *catalog += 2;
            rendezvous(1);
            n.lock();
            *catalog += 4;
            n.unlock();
        });
        let n = &native;
        let retirement = scope.spawn(move || {
            n.lock();
            rendezvous(2);
            let mut journal = JOURNAL.lock().unwrap();
            *journal += 8;
            n.unlock();
        });
        let publication = scope.spawn(|| {
            let mut journal = JOURNAL.lock().unwrap();
            *journal += 16;
            rendezvous(4);
            let mut catalog = CATALOG.lock().unwrap();
            *catalog += 32;
        });
        migration.join().unwrap();
        retirement.join().unwrap();
        publication.join().unwrap();
    });
}

// C code
/*
#include <pthread.h>
#include <stddef.h>
_Static_assert(sizeof(pthread_mutex_t) == 40, "unsupported pthread mutex size");
_Static_assert(_Alignof(pthread_mutex_t) == 8, "unsupported pthread mutex alignment");
*/
