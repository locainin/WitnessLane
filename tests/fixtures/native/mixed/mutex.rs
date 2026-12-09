//! Single-file WitnessLane mutex fixture for x86_64 Linux with glibc.
//! Build: rustc --edition=2021 -g witnesslane_mixed_mutex.rs
//! The default run intentionally blocks. Pass --control for a finishing run.

#[cfg(not(all(
    target_os = "linux",
    target_env = "gnu",
    target_arch = "x86_64",
    target_pointer_width = "64",
)))]
compile_error!("this fixture requires the x86_64 Linux glibc ABI");

use std::cell::UnsafeCell;
use std::ffi::c_int;
use std::marker::PhantomData;
use std::process;
use std::ptr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

// Opaque storage for the glibc x86_64 ABI. Rust never inspects these bytes.
#[repr(C, align(8))]
struct PthreadMutexT {
    _bytes: [u8; 40],
}

#[repr(C, align(4))]
struct PthreadMutexAttrT {
    _bytes: [u8; 4],
}

#[link(name = "pthread")]
unsafe extern "C" {
    fn pthread_mutex_init(lock: *mut PthreadMutexT, attr: *const PthreadMutexAttrT) -> c_int;
    fn pthread_mutex_lock(lock: *mut PthreadMutexT) -> c_int;
    fn pthread_mutex_unlock(lock: *mut PthreadMutexT) -> c_int;
    fn pthread_mutex_destroy(lock: *mut PthreadMutexT) -> c_int;
}

struct NativeMutex {
    storage: Box<UnsafeCell<PthreadMutexT>>,
}

// SAFETY: the allocation stays at one address, and shared callers only reach
// the bytes through pthread operations. Destruction requires exclusive access.
unsafe impl Sync for NativeMutex {}

impl NativeMutex {
    fn new() -> Self {
        let storage = Box::new(UnsafeCell::new(PthreadMutexT { _bytes: [0; 40] }));
        // SAFETY: fresh ABI-sized and aligned storage. Null selects the
        // process-private default attributes. Only successful init makes Self.
        check_pthread("pthread_mutex_init", unsafe {
            pthread_mutex_init(storage.get(), ptr::null())
        });
        Self { storage }
    }

    fn lock(&self) -> NativeGuard<'_> {
        // SAFETY: the shared borrow keeps the initialized storage live.
        check_pthread("pthread_mutex_lock", unsafe {
            pthread_mutex_lock(self.storage.get())
        });
        NativeGuard {
            mutex: self,
            _same_thread: PhantomData,
        }
    }
}

impl Drop for NativeMutex {
    fn drop(&mut self) {
        // SAFETY: the scoped workers have finished, so no owners or waiters
        // can remain. The raw pointer never escapes the direct pthread calls.
        check_pthread("pthread_mutex_destroy", unsafe {
            pthread_mutex_destroy(self.storage.get())
        });
    }
}

struct NativeGuard<'a> {
    mutex: &'a NativeMutex,
    _same_thread: PhantomData<*mut ()>,
}

impl Drop for NativeGuard<'_> {
    fn drop(&mut self) {
        // SAFETY: construction requires a successful lock, and the guard
        // cannot be sent to another thread.
        check_pthread("pthread_mutex_unlock", unsafe {
            pthread_mutex_unlock(self.mutex.storage.get())
        });
    }
}

fn check_pthread(operation: &str, result: c_int) {
    if result != 0 {
        eprintln!("{operation}: {}", std::io::Error::from_raw_os_error(result));
        process::abort();
    }
}

static CHECKPOINT: Mutex<u64> = Mutex::new(0);
static ROUTE_EPOCH: Mutex<u64> = Mutex::new(1);

struct Journal {
    latch: NativeMutex,
    durable_tail: AtomicU64,
}

// A one-shot cutover gate. Each worker enters after it owns its first lock.
// The gate itself has no mutex or condition variable in the wait graph.
struct Cutover(AtomicUsize);

impl Cutover {
    fn arrive(&self) {
        self.0.fetch_add(1, Ordering::AcqRel);
        while self.0.load(Ordering::Acquire) != 3 {
            thread::yield_now();
        }
    }
}

fn advance_checkpoint(tail: u64) {
    let mut checkpoint = CHECKPOINT.lock().unwrap();
    *checkpoint = (*checkpoint).max(tail);
}

fn replay_journal(journal: &Journal, cutover: &Cutover) {
    let latch = journal.latch.lock();
    let tail = journal.durable_tail.load(Ordering::Relaxed);
    cutover.arrive();
    advance_checkpoint(tail);
    drop(latch);
}

fn current_route_epoch() -> u64 {
    *ROUTE_EPOCH.lock().unwrap()
}

fn publish_manifest(cutover: &Cutover) {
    let mut checkpoint = CHECKPOINT.lock().unwrap();
    cutover.arrive();
    *checkpoint = (*checkpoint).max(current_route_epoch());
}

fn read_durable_tail(journal: &Journal) -> u64 {
    let _latch = journal.latch.lock();
    journal.durable_tail.load(Ordering::Relaxed)
}

fn refresh_routes(journal: &Journal, cutover: &Cutover, reconcile: bool) {
    let mut epoch = ROUTE_EPOCH.lock().unwrap();
    cutover.arrive();
    let floor = if reconcile {
        read_durable_tail(journal)
    } else {
        0
    };
    *epoch = (*epoch).max(floor) + 1;
}

fn start_worker<T>(started: std::io::Result<T>) {
    if let Err(error) = started {
        // A partial launch cannot complete the three-party gate.
        eprintln!("could not start worker: {error}");
        process::abort();
    }
}

fn main() {
    let mut args = std::env::args_os();
    let _ = args.next();
    let reconcile = match (args.next(), args.next()) {
        (None, None) => true,
        (Some(arg), None) if arg == "--control" => false,
        (Some(arg), None) if arg == "--help" || arg == "-h" => {
            println!("usage: witnesslane_mixed_mutex [--control]");
            return;
        }
        _ => {
            eprintln!("usage: witnesslane_mixed_mutex [--control]");
            process::exit(2);
        }
    };

    let journal = Journal {
        latch: NativeMutex::new(),
        durable_tail: AtomicU64::new(41),
    };
    let cutover = Cutover(AtomicUsize::new(0));

    thread::scope(|scope| {
        start_worker(
            thread::Builder::new()
                .name("journal-replay".into())
                .spawn_scoped(scope, || replay_journal(&journal, &cutover)),
        );
        start_worker(
            thread::Builder::new()
                .name("manifest-pub".into())
                .spawn_scoped(scope, || publish_manifest(&cutover)),
        );
        start_worker(
            thread::Builder::new()
                .name("route-refresh".into())
                .spawn_scoped(scope, || refresh_routes(&journal, &cutover, reconcile)),
        );
    });
}
