// Provides Rust wrappers for the linked native recorder
// Records observed values, scopes, threads, and checks
// Keeps recorder calls behind a small C interface

//! Small safe wrapper around the linked C observer

use std::ffi::{CStr, c_char, c_int};
use std::marker::PhantomData;
use std::rc::Rc;

// The linked recorder accepts static NUL-terminated site IDs and integer payloads
unsafe extern "C" {
    fn witness_event(kind: c_int, site: *const c_char, value: u64, extra: u64);
    fn witness_thread_id() -> u64;
}

const THREAD_START: c_int = 1;
const THREAD_END: c_int = 2;
const SCOPE_ENTER: c_int = 3;
const SCOPE_EXIT: c_int = 4;
const SCOPE_ABORT: c_int = 5;
const READ: c_int = 6;
const WRITE: c_int = 7;
const BARRIER_ARRIVE: c_int = 8;
const BARRIER_LEAVE: c_int = 9;
const JOIN: c_int = 10;
const CHECK: c_int = 11;
const STATUS: c_int = 12;
const POINTER_VALUE: c_int = 13;

fn emit(kind: c_int, site: &'static CStr, value: u64, extra: u64) {
    // SAFETY: site is a static C string and the recorder keeps no pointer
    unsafe { witness_event(kind, site.as_ptr(), value, extra) }
}

/// Returns the calling native thread's run-local ID
#[must_use]
pub fn thread_id() -> u64 {
    // SAFETY: the recorder returns the calling native thread's ID
    unsafe { witness_thread_id() }
}

/// Records a value already read by the application
pub fn read(site: &'static CStr, value: u32) {
    emit(READ, site, u64::from(value), 0);
}

/// Records the argument already written by the application
pub fn write(site: &'static CStr, value: u32) {
    emit(WRITE, site, u64::from(value), 0);
}

/// Records an address and a value already read by the application
pub fn read_at(site: &'static CStr, value: u32, address: *const u32) {
    emit(READ, site, u64::from(value), address.addr() as u64);
}

/// Records an address and a value already written by the application
pub fn write_at(site: &'static CStr, value: u32, address: *const u32) {
    emit(WRITE, site, u64::from(value), address.addr() as u64);
}

/// Records a pointer argument without reading its target
pub fn pointer<T>(site: &'static CStr, address: *const T) {
    emit(POINTER_VALUE, site, address.addr() as u64, 0);
}

macro_rules! addressed_unsigned {
    ($value:ty, $read:ident, $write:ident) => {
        /// Records the existing value and address of a scalar read
        pub fn $read(site: &'static CStr, value: $value, address: *const $value) {
            emit(READ, site, u64::from(value), address.addr() as u64);
        }

        /// Records the existing value and address of a scalar write
        pub fn $write(site: &'static CStr, value: $value, address: *const $value) {
            emit(WRITE, site, u64::from(value), address.addr() as u64);
        }
    };
}

addressed_unsigned!(u8, read_at_u8, write_at_u8);
addressed_unsigned!(u16, read_at_u16, write_at_u16);
addressed_unsigned!(u64, read_at_u64, write_at_u64);

/// Records arrival before entering a reviewed barrier
pub fn barrier_arrive(site: &'static CStr, generation: u64) {
    emit(BARRIER_ARRIVE, site, generation, 0);
}

/// Records return from a reviewed barrier
pub fn barrier_leave(site: &'static CStr, generation: u64) {
    emit(BARRIER_LEAVE, site, generation, 0);
}

/// Records a completed join of the identified native thread
pub fn join(site: &'static CStr, thread: u64) {
    emit(JOIN, site, thread, 0);
}

/// Records the operands of a real equality check
pub fn check(site: &'static CStr, actual: u32, expected: u32) {
    emit(CHECK, site, u64::from(actual), u64::from(expected));
}

/// Closes an observed scope on the thread that entered it
#[derive(Debug)]
#[must_use = "keep the guard alive until the observed scope ends"]
pub struct Scope {
    site: &'static CStr,
    _thread_affinity: PhantomData<Rc<()>>,
}

impl Scope {
    /// Begins a scope whose guard observes return or unwinding
    pub fn enter(site: &'static CStr) -> Self {
        emit(SCOPE_ENTER, site, 0, 0);
        Self {
            site,
            _thread_affinity: PhantomData,
        }
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        let kind = if std::thread::panicking() {
            SCOPE_ABORT
        } else {
            SCOPE_EXIT
        };
        emit(kind, self.site, 0, 0);
    }
}

/// Identifies whether this thread owns the final recorder status
#[derive(Debug)]
pub enum ThreadRole {
    Main,
    Worker,
}

/// Closes a thread observation on the same native thread
#[derive(Debug)]
#[must_use = "keep the guard alive until the observed thread ends"]
pub struct Thread {
    site: &'static CStr,
    role: ThreadRole,
    _thread_affinity: PhantomData<Rc<()>>,
}

impl Thread {
    /// Starts an observation for the current native thread
    pub fn start(site: &'static CStr, role: ThreadRole) -> Self {
        emit(THREAD_START, site, 0, 0);
        Self {
            site,
            role,
            _thread_affinity: PhantomData,
        }
    }
}

impl Drop for Thread {
    fn drop(&mut self) {
        if matches!(self.role, ThreadRole::Main) {
            emit(STATUS, self.site, 0, 0);
        }
        emit(THREAD_END, self.site, 0, 0);
    }
}
