//! Derives a nonzero interior offset from a foreign scalar read
//! Keeps allocation and invalid release attempts in the Rust host
//! Uses direct libc allocation so generation evidence remains supported

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_offset_probe(base: *mut u8) -> u32;
}

fn main() {
    // SAFETY: the successful allocation provides 64 writable bytes
    let packet = unsafe { malloc(64) }.cast::<u8>();
    if packet.is_null() {
        std::process::exit(2);
    }

    // SAFETY: these offsets are inside the live allocation
    unsafe {
        *packet = 7;
        *packet.wrapping_add(1) = 13;
        *packet.wrapping_add(2) = 23;
    }

    // SAFETY: C reads only the first three live bytes
    let offset = unsafe { lb_offset_probe(packet) };
    if offset == 0 || offset >= 64 {
        // SAFETY: packet is still the unique live base pointer
        unsafe { free(packet.cast()) };
        std::process::exit(3);
    }

    // The checked offset remains within the live allocation
    let interior = packet.wrapping_add(offset as usize);
    // SAFETY: the selected byte remains live before the invalid release attempt
    unsafe { *interior ^= 0xa5 };

    // INTENTIONAL UB: libc free requires the allocation base pointer
    unsafe { free(interior.cast()) };
}

// C code
/*
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // _Exit retains the invalid attempt without returning into allocator state
    _Exit(EXIT_SUCCESS);
}

uint32_t lb_offset_probe(uint8_t *base) {
    if (base == 0) return 0;
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return 0;

    // The caller provides three initialized live bytes
    uint8_t seed = *(volatile uint8_t *)&base[0];
    seed ^= *(volatile uint8_t *)&base[1];
    seed ^= *(volatile uint8_t *)&base[2];
    return (uint32_t)(seed % UINT8_C(13)) + UINT32_C(1);
}
*/
