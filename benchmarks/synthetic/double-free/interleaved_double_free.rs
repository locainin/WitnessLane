//! Interleaves two allocations before repeating one generation's release
//! Keeps both aliases and both allocation lineages local to the host

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_interleave_touch(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a fresh allocation
    let first = unsafe { malloc(16) }.cast::<u8>();
    if first.is_null() {
        std::process::exit(2);
    }
    // SAFETY: calloc returns null or a fresh zeroed allocation
    let second = unsafe { calloc(16, 1) }.cast::<u8>();
    if second.is_null() {
        // SAFETY: first remains the unique live base pointer
        unsafe { free(first.cast()) };
        std::process::exit(3);
    }

    // SAFETY: both pointers name distinct live writable allocations
    unsafe {
        first.write(89);
        second.write(97);
    }
    let old_alias = first;
    // SAFETY: both calls borrow a live byte and install the abort handler
    let first_live = unsafe { lb_interleave_touch(first) };
    // SAFETY: second remains live and independent of first
    let second_live = unsafe { lb_interleave_touch(second) };
    if first_live != 89 || second_live != 97 {
        // SAFETY: neither live allocation has been released yet
        unsafe {
            free(first.cast());
            free(second.cast());
        }
        std::process::exit(4);
    }

    // SAFETY: each call releases its own live base pointer
    unsafe {
        free(first.cast());
        free(second.cast());
    }
    // SAFETY: intentionally violated because first is already released
    unsafe { free(old_alias.cast()) };
}

// C code
/*
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // Preserve completed recorder writes after allocator rejection
    _Exit(EXIT_SUCCESS);
}

uint32_t lb_interleave_touch(uint8_t *value) {
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return 0;

    // Each call borrows one live allocation from the host
    return (uint32_t)*(volatile uint8_t *)value;
}
*/
