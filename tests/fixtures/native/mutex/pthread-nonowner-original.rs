//! Run with `wl ./witnesslane_nonowner_unlock.rs` on x86-64 GNU/Linux.
//! In-scope check: invalid mutex operation (non-owner unlock).
//! Oracle: the worker gets EPERM while main owns the error-checking mutex.

#[cfg(not(all(
    target_os = "linux",
    target_env = "gnu",
    target_arch = "x86_64",
    target_pointer_width = "64"
)))]
compile_error!("this fixture uses the x86-64 GNU/Linux pthread ABI");

use std::cell::UnsafeCell;
use std::ffi::c_int;
use std::mem::MaybeUninit;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::thread;

const PTHREAD_MUTEX_ERRORCHECK: c_int = 2;
const EPERM: c_int = 1;

#[repr(C, align(8))]
struct NativeMutex {
    _storage: [u8; 40],
}

#[repr(C, align(4))]
struct NativeAttr {
    _storage: [u8; 4],
}

#[link(name = "pthread")]
unsafe extern "C" {
    fn pthread_mutexattr_init(attr: *mut NativeAttr) -> c_int;
    fn pthread_mutexattr_settype(attr: *mut NativeAttr, kind: c_int) -> c_int;
    fn pthread_mutexattr_destroy(attr: *mut NativeAttr) -> c_int;
    fn pthread_mutex_init(mutex: *mut NativeMutex, attr: *const NativeAttr) -> c_int;
    fn pthread_mutex_lock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_destroy(mutex: *mut NativeMutex) -> c_int;
}

fn check(operation: &str, code: c_int) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("{operation} returned {code}"))
    }
}

/// The caller must supply writable, aligned, uninitialized mutex storage.
unsafe fn init_errorcheck(mutex: *mut NativeMutex) -> Result<(), String> {
    let mut storage = MaybeUninit::<NativeAttr>::uninit();
    let attr = storage.as_mut_ptr();

    // SAFETY: attr points to live, aligned, uninitialized attribute storage.
    check("attribute init", unsafe { pthread_mutexattr_init(attr) })?;
    // SAFETY: attr was initialized successfully and the kind is supported.
    let init = check("attribute settype", unsafe {
        pthread_mutexattr_settype(attr, PTHREAD_MUTEX_ERRORCHECK)
    })
    .and_then(|()| {
        // SAFETY: mutex meets the caller contract and attr is configured.
        check("mutex init", unsafe { pthread_mutex_init(mutex, attr) })
    });

    // SAFETY: attr was initialized and is no longer needed.
    let cleanup = check("attribute destroy", unsafe { pthread_mutexattr_destroy(attr) });
    init?;
    if let Err(error) = cleanup {
        // SAFETY: mutex initialization succeeded and no one has locked it.
        let _ = unsafe { pthread_mutex_destroy(mutex) };
        return Err(error);
    }
    Ok(())
}

fn exercise() -> Result<(), String> {
    let storage = UnsafeCell::new(MaybeUninit::<NativeMutex>::uninit());
    let mutex = storage.get().cast::<NativeMutex>();

    // SAFETY: storage lives at a fixed address through mutex destruction.
    unsafe { init_errorcheck(mutex) }?;
    // SAFETY: mutex is initialized, unlocked, and not yet shared.
    if let Err(error) = check("main lock", unsafe { pthread_mutex_lock(mutex) }) {
        // SAFETY: a failed lock on this private, non-robust mutex acquires nothing.
        let _ = unsafe { pthread_mutex_destroy(mutex) };
        return Err(error);
    }

    let shared = AtomicPtr::new(mutex);
    let attempt = thread::scope(|scope| {
        let worker = thread::Builder::new()
            .spawn_scoped(scope, || {
                let target = shared.load(Ordering::Relaxed);
                // SAFETY: the mutex stays live until after join. This is an
                // error-checking mutex, so a non-owner unlock returns EPERM.
                unsafe { pthread_mutex_unlock(target) }
            })
            .map_err(|error| format!("worker spawn failed: {error}"))?;
        worker.join().map_err(|_| String::from("worker panicked"))
    });

    if matches!(attempt, Ok(0)) {
        return Err(String::from("unexpected success from the non-owner unlock"));
    }

    // SAFETY: the worker has joined and no successful unlock occurred.
    check("main unlock", unsafe { pthread_mutex_unlock(mutex) })?;
    // SAFETY: no thread is using the initialized, now-unlocked mutex.
    check("mutex destroy", unsafe { pthread_mutex_destroy(mutex) })?;

    let code = attempt?;
    if code != EPERM {
        return Err(format!("worker unlock returned {code}, expected EPERM ({EPERM})"));
    }
    println!("invalid mutex operation: worker non-owner unlock returned EPERM ({code})");
    Ok(())
}

fn main() {
    if let Err(error) = exercise() {
        eprintln!("fixture: {error}");
        std::process::exit(1);
    }
}
