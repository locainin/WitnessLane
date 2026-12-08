// Observes the workers of supported Rust scopes
// Passes native thread tokens to the recorder
// Records the joins initiated by scope completion

// The same runtime supports programs with only a subset of observed primitives
#![allow(dead_code)]

use std::cell::RefCell;
use std::ffi::{CStr, c_char, c_int};
use std::thread;

unsafe extern "C" {
    fn witness_thread_id() -> u64;
    fn witness_thread_token() -> u64;
    fn witness_thread_bind_next_token(token: u64, site: *const c_char) -> i32;
    fn witness_thread_observe(site: *const c_char, token: u64, parent: u64, started: c_int);
    fn witness_join_observe(site: *const c_char, token: u64, started: c_int);
}

/// Wrapper around std::thread::JoinHandle that records the native join wait edge
pub struct JoinHandle<T> {
    inner: thread::JoinHandle<T>,
    site: &'static CStr,
    token: u64,
}

impl<T> JoinHandle<T> {
    pub fn join(self) -> thread::Result<T> {
        // SAFETY: site is static and token came from witness_thread_token
        unsafe { witness_join_observe(self.site.as_ptr(), self.token, 1) };
        let result = self.inner.join();
        // SAFETY: site is static and token came from witness_thread_token
        unsafe { witness_join_observe(self.site.as_ptr(), self.token, 0) };
        result
    }

    pub fn thread(&self) -> &thread::Thread {
        self.inner.thread()
    }

    pub fn is_finished(&self) -> bool {
        self.inner.is_finished()
    }
}

/// Spawns a standard Rust thread while recording its native thread token and join edge
pub fn spawn_handle<F, T>(site: &'static CStr, work: F) -> JoinHandle<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    // SAFETY: the C recorder allocates the token and returns the native thread ID
    let (token, parent) = unsafe { (witness_thread_token(), witness_thread_id()) };
    let inner = thread::spawn(move || {
        // SAFETY: the site is static and the token came from the recorder
        unsafe { witness_thread_observe(site.as_ptr(), token, parent, 1) };
        let _event = WorkerEvent {
            site,
            token,
            parent,
        };
        work()
    });
    JoinHandle { inner, site, token }
}

/// Tracks the workers that are implicitly joined at the end of a scope
pub struct Scope {
    site: &'static CStr,
    tokens: RefCell<Vec<u64>>,
}

impl Scope {
    pub fn new(site: &'static CStr) -> Self {
        Self {
            site,
            tokens: RefCell::new(Vec::new()),
        }
    }

    pub fn wrap<F, T>(&self, site: &'static CStr, work: F) -> impl FnOnce() -> T + Send + use<F, T>
    where
        F: FnOnce() -> T + Send,
    {
        // When link-time pthread_create wrapping is active, bind the token so
        // __wrap_pthread_create reuses it without duplicating thread-start/end events.
        // Otherwise (e.g. non-wrapped unit tests or TSan), emit lifecycle events in the closure.
        let token = unsafe { witness_thread_token() };
        let parent = unsafe { witness_thread_id() };
        let wrapped = unsafe { witness_thread_bind_next_token(token, site.as_ptr()) != 0 };
        self.tokens.borrow_mut().push(token);
        move || {
            let _guard = if wrapped {
                None
            } else {
                unsafe { witness_thread_observe(site.as_ptr(), token, parent, 1) };
                Some(WorkerEvent {
                    site,
                    token,
                    parent,
                })
            };
            work()
        }
    }

    pub fn before_join(&self) -> ScopeWait<'_> {
        ScopeWait(self)
    }

    pub fn finish(&self) {
        for token in self.tokens.borrow().iter().copied() {
            // SAFETY: sites are static and every token came from the recorder
            unsafe { witness_join_observe(self.site.as_ptr(), token, 0) };
        }
    }
}

struct WorkerEvent {
    site: &'static CStr,
    token: u64,
    parent: u64,
}

impl Drop for WorkerEvent {
    fn drop(&mut self) {
        // SAFETY: the site is static and the token came from the recorder
        unsafe { witness_thread_observe(self.site.as_ptr(), self.token, self.parent, 0) };
    }
}

/// Marks the point where a scope begins its implicit joins
pub struct ScopeWait<'a>(&'a Scope);

impl Drop for ScopeWait<'_> {
    fn drop(&mut self) {
        for token in self.0.tokens.borrow().iter().copied() {
            // SAFETY: the site is static and every token came from the recorder
            unsafe { witness_join_observe(self.0.site.as_ptr(), token, 1) };
        }
    }
}
