//! Releases one allocation twice through two local pointer names
//! Calls C while the allocation is still valid to preserve mixed execution
//! Keeps both release attempts in the allocating language

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_double_touch(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: the successful allocation contains one byte
    let primary = unsafe { malloc(size_of::<u8>()) }.cast::<u8>();
    if primary.is_null() {
        std::process::exit(2);
    }

    // SAFETY: primary names live writable storage
    unsafe { primary.write(0x68) };
    let release_alias = primary;
    // SAFETY: C receives a live exclusive borrow before either release
    let touched = unsafe { lb_double_touch(primary) };
    if touched == 0 {
        std::process::exit(3);
    }

    // SAFETY: the first call releases the unique malloc base pointer
    unsafe { free(primary.cast()) };
    // INTENTIONAL UB: release_alias names the already released generation
    unsafe { free(release_alias.cast()) };
}

// C code
/*
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // _Exit retains completed recorder writes without returning into corrupted state
    _Exit(EXIT_SUCCESS);
}

uint32_t lb_double_touch(uint8_t *value) {
    if (value == 0) return 0;
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return 0;

    // The host calls this only while the allocation is live
    uint8_t current = *(volatile uint8_t *)value;
    uint8_t updated = (uint8_t)(current * UINT8_C(17) + UINT8_C(29));
    *(volatile uint8_t *)value = updated;
    return (uint32_t)updated;
}
*/
