//! Linux x86-64 with glibc. One Rust file, no Cargo or companion source.
//!
//!     wl checkpoint_bridge.rs
//!     wl checkpoint_bridge.rs --env WL_CHECKPOINT_MODE=drain
//!     wl checkpoint_bridge.rs --env WL_CHECKPOINT_MODE=blocked
//!
//! Standalone build: rustc --edition=2021 -g checkpoint_bridge.rs
//! The default and blocked modes intentionally stay running.
//! C-side source stepping is not expected for system glibc.

#![forbid(unsafe_op_in_unsafe_fn)]

#[cfg(not(all(target_os = "linux", target_env = "gnu", target_arch = "x86_64", target_pointer_width = "64")))]
compile_error!("This fixture requires the Linux x86-64 glibc pthread ABI.");

use std::cell::UnsafeCell;
use std::env;
use std::ffi::{c_int, c_void};
use std::mem::{size_of, MaybeUninit};
use std::ptr;
use std::sync::{Arc, Barrier, Mutex, MutexGuard, PoisonError};
use std::thread;

#[repr(C, align(8))]
struct PthreadStorage([u8; 40]);

unsafe extern "C" {
    fn pthread_mutex_init(mutex: *mut PthreadStorage, attr: *const c_void) -> c_int;
    fn pthread_mutex_destroy(mutex: *mut PthreadStorage) -> c_int;
    fn pthread_mutex_lock(mutex: *mut PthreadStorage) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut PthreadStorage) -> c_int;
    fn qsort_r(
        base: *mut c_void,
        count: usize,
        size: usize,
        compare: unsafe extern "C" fn(*const c_void, *const c_void, *mut c_void) -> c_int,
        arg: *mut c_void,
    );
}

struct NativeMutex(Box<UnsafeCell<MaybeUninit<PthreadStorage>>>);

// The initialized pthread mutex never moves, and all operations on the
// shared storage are performed by pthreads. NativeGuard stays on its owner.
unsafe impl Sync for NativeMutex {}

impl NativeMutex {
    fn new() -> Self {
        let slot = Self(Box::new(UnsafeCell::new(MaybeUninit::uninit())));
        // SAFETY: The pointer refers to stable, correctly aligned storage with
        // the glibc pthread_mutex_t size. A null attr selects private defaults.
        check(unsafe { pthread_mutex_init(slot.raw(), ptr::null()) });
        slot
    }

    fn raw(&self) -> *mut PthreadStorage {
        self.0.get().cast()
    }

    #[inline(never)]
    fn lock(&self) -> NativeGuard<'_> {
        // SAFETY: This object is initialized, alive and never moved.
        check(unsafe { pthread_mutex_lock(self.raw()) });
        NativeGuard {
            mutex: self,
            owner: std::marker::PhantomData,
        }
    }
}

impl Drop for NativeMutex {
    fn drop(&mut self) {
        // SAFETY: The final owner can drop this only after every borrower and
        // guard is gone. In a deliberately hung run this destructor never runs.
        check(unsafe { pthread_mutex_destroy(self.raw()) });
    }
}

struct NativeGuard<'a> {
    mutex: &'a NativeMutex,
    // Raw pointers are not Send. The mutex must be released by its owner.
    owner: std::marker::PhantomData<*mut ()>,
}

impl Drop for NativeGuard<'_> {
    fn drop(&mut self) {
        // SAFETY: Each guard is created after a successful lock and cannot
        // be sent to another thread. It drops exactly once.
        check(unsafe { pthread_mutex_unlock(self.mutex.raw()) });
    }
}

fn check(rc: c_int) {
    if rc != 0 {
        // Also valid when reached from the glibc comparator callback.
        std::process::abort();
    }
}

#[derive(Clone, Copy)]
enum Slot {
    Rust(usize),
    Native(usize),
}

#[derive(Clone, Copy)]
enum Mode {
    Cycle,
    Drain,
    Blocked,
}

#[derive(Clone, Copy)]
struct Job {
    name: &'static str,
    held: Slot,
    next: Slot,
}

// The rehearsal and live round share the same routes and lock sites.
const JOBS: [Job; 6] = [
    Job { name: "wl-publish", held: Slot::Rust(0), next: Slot::Native(1) },
    Job { name: "wl-replay", held: Slot::Rust(1), next: Slot::Native(0) },
    Job { name: "wl-notes", held: Slot::Native(1), next: Slot::Rust(1) },
    Job { name: "wl-archive", held: Slot::Native(0), next: Slot::Rust(0) },
    Job { name: "wl-receipt", held: Slot::Native(2), next: Slot::Rust(1) },
    Job { name: "wl-watch", held: Slot::Rust(2), next: Slot::Native(2) },
];

struct Replay {
    rust: [Mutex<()>; 3],
    native: [NativeMutex; 3],
    ready: Barrier,
    mode: Mode,
}

struct SortContext<'a> {
    replay: &'a Replay,
    next: Slot,
    park: bool,
}

#[inline(never)]
unsafe extern "C" fn compare(
    a: *const c_void,
    b: *const c_void,
    arg: *mut c_void,
) -> c_int {
    // SAFETY: qsort_r passes the live context and two initialized u32
    // elements for the duration of the synchronous call.
    let (a, b, ctx) = unsafe {
        (a.cast::<u32>().read_unaligned(), b.cast::<u32>().read_unaligned(),
         &*arg.cast::<SortContext<'_>>())
    };

    if a == b {
        if ctx.park {
            // Keep the caller's C mutex held without requesting another mutex.
            loop {
                thread::park();
            }
        }
        ctx.replay.visit(ctx.next);
    }

    match a.cmp(&b) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    }
}

fn order_tied_records(replay: &Replay, next: Slot, park: bool) {
    let mut pair = [7_u32, 7_u32];
    let mut ctx = SortContext { replay, next, park };
    // SAFETY: pair and ctx are separate live objects. The bridge sorts
    // exactly two u32 values and retains neither pointer.
    unsafe {
        qsort_r(
            pair.as_mut_ptr().cast(),
            pair.len(),
            size_of::<u32>(),
            compare,
            (&mut ctx as *mut SortContext<'_>).cast(),
        );
    }
}

impl Replay {
    #[inline(never)]
    fn lock_rust(&self, slot: usize) -> MutexGuard<'_, ()> {
        self.rust[slot].lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn visit(&self, slot: Slot) {
        match slot {
            Slot::Rust(index) => drop(self.lock_rust(index)),
            Slot::Native(index) => drop(self.native[index].lock()),
        }
    }

    fn rendezvous(&self, live: bool) {
        if live {
            self.ready.wait();
        }
    }

    fn worker(&self, job: Job, live: bool) {
        match job.held {
            Slot::Rust(index) => {
                let held = self.lock_rust(index);
                self.rendezvous(live);
                if live && index == 0 && matches!(self.mode, Mode::Drain) {
                    drop(held);
                    self.visit(job.next);
                } else {
                    self.visit(job.next);
                    drop(held);
                }
            }
            Slot::Native(index) => {
                let held = self.native[index].lock();
                self.rendezvous(live);
                let park = live && index == 0 && matches!(self.mode, Mode::Blocked);
                order_tied_records(self, job.next, park);
                drop(held);
            }
        }
    }
}

fn spawn(replay: &Arc<Replay>, job: Job, live: bool) -> thread::JoinHandle<()> {
    let replay = Arc::clone(replay);
    thread::Builder::new()
        .name(job.name.to_owned())
        .spawn(move || replay.worker(job, live))
        .expect("could not start worker")
}

fn main() {
    let mode = match env::var("WL_CHECKPOINT_MODE").as_deref() {
        Err(env::VarError::NotPresent) | Ok("cycle") => Mode::Cycle,
        Ok("drain") => Mode::Drain,
        Ok("blocked") => Mode::Blocked,
        _ => {
            eprintln!("WL_CHECKPOINT_MODE must be cycle, drain, or blocked");
            std::process::exit(2);
        }
    };

    let replay = Arc::new(Replay {
        rust: [Mutex::new(()), Mutex::new(()), Mutex::new(())],
        native: [NativeMutex::new(), NativeMutex::new(), NativeMutex::new()],
        ready: Barrier::new(JOBS.len()),
        mode,
    });

    for job in JOBS {
        spawn(&replay, job, false).join().expect("rehearsal failed");
    }
    println!("serial rehearsal complete");

    let mut live = Vec::with_capacity(JOBS.len());
    for job in JOBS {
        live.push(spawn(&replay, job, true));
    }
    println!("live checkpoint launched");

    for worker in live {
        worker.join().expect("checkpoint worker failed");
    }
    println!("live checkpoint drained");
}

