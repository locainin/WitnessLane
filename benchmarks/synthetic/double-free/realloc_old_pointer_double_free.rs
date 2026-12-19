//! Releases the old generation through realloc and a retained local alias
//! Calls C while the original allocation is still live

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn realloc(pointer: *mut c_void, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_realloc_release_probe(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a fresh allocation
    let value = unsafe { malloc(64) }.cast::<u8>();
    if value.is_null() {
        std::process::exit(2);
    }
    // SAFETY: value names a live writable byte
    unsafe { value.write(71) };
    let old_alias = value;

    // SAFETY: C reads the live byte and installs the abort handler
    let live = unsafe { lb_realloc_release_probe(value) };
    if live != 71 {
        // SAFETY: value remains the unique live base pointer
        unsafe { free(value.cast()) };
        std::process::exit(3);
    }

    // SAFETY: value is a live base pointer and the new size is nonzero
    let grown = unsafe { realloc(value.cast(), 2 * 1024 * 1024) }.cast::<u8>();
    if grown.is_null() {
        // SAFETY: a failed nonzero realloc leaves value live
        unsafe { free(value.cast()) };
        std::process::exit(4);
    }

    // SAFETY: intentionally violated because realloc ended the old generation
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

uint32_t lb_realloc_release_probe(uint8_t *value) {
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return 0;

    // The original allocation remains live during this call
    return (uint32_t)*(volatile uint8_t *)value;
}
*/
