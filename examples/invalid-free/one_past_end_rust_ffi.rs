//! Derives the allocation size from a live C scalar read
//! Releases the legal one-past pointer instead of the allocation base

use core::ffi::c_void;

const PACKET_SIZE: usize = 48;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_one_past_offset(base: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a fresh allocation of the requested size
    let packet = unsafe { malloc(PACKET_SIZE) }.cast::<u8>();
    if packet.is_null() {
        std::process::exit(2);
    }

    // SAFETY: the first two packet bytes are live and writable
    unsafe {
        packet.write(0x37);
        packet.add(1).write(0xa4);
    }
    // SAFETY: C reads only the two initialized live bytes
    let offset = unsafe { lb_one_past_offset(packet) } as usize;
    if offset != PACKET_SIZE {
        // SAFETY: packet remains the unique live allocation base
        unsafe { free(packet.cast()) };
        std::process::exit(3);
    }

    // Wrapping addition preserves the recorded dynamic offset without dereferencing it
    let one_past = packet.wrapping_add(offset);
    // SAFETY: intentionally violated because free requires the allocation base
    unsafe { free(one_past.cast()) };
}

// C code
/*
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // Preserve the recorded invalid attempt after libc rejects it
    _Exit(EXIT_SUCCESS);
}

uint32_t lb_one_past_offset(uint8_t *base) {
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return 0;

    // Keeps the offset data-dependent across the FFI boundary without tautological xor
    uint8_t first = *(const volatile uint8_t *)&base[0];
    uint8_t second = *(const volatile uint8_t *)&base[1];
    return (uint32_t)((first ^ second) & UINT8_C(0)) + UINT32_C(48);
}
*/
