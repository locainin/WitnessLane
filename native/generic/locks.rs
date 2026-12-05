// Observes the workers of supported Rust scopes
// Passes native thread tokens to the recorder
// Records the joins initiated by scope completion

// The same runtime supports programs with only a subset of observed primitives
#![allow(dead_code)]

use std::cell::RefCell;
use std::ffi::{CStr, c_char, c_int};

unsafe extern "C" {
    fn witness_thread_id() -> u64;
    fn witness_thread_token() -> u64;
    fn witness_thread_observe(site: *const c_char, token: u64, parent: u64, started: c_int);
    fn witness_join_observe(site: *const c_char, token: u64, started: c_int);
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
        // SAFETY: the C recorder allocates the token and returns the native thread ID
        let (token, parent) = unsafe { (witness_thread_token(), witness_thread_id()) };
        self.tokens.borrow_mut().push(token);
        move || {
            // SAFETY: the site is static and the token came from the recorder
            unsafe { witness_thread_observe(site.as_ptr(), token, parent, 1) };
            let _event = WorkerEvent {
                site,
                token,
                parent,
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
