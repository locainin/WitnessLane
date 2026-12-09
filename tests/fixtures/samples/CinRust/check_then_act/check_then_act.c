// C and Rust both approve the last seat before either claims it.
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_seat_gate(void);
extern uint32_t mx_seat_reserve(uint32_t (*available)(void), void (*claim)(void));
static _Atomic uint32_t seats = 1;
static uint32_t rust_booking;
static uint32_t available(void) { return atomic_load(&seats); }
static void claim(void) { atomic_store(&seats, 0); }
static void *rust_worker(void *unused) {
    (void)unused;
    rust_booking = mx_seat_reserve(available, claim);
    return NULL;
}
int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, rust_worker, NULL) != 0) abort();
    uint32_t booking = available();
    mx_seat_gate();
    if (booking != 0) claim();
    if (pthread_join(worker, NULL) != 0) abort();
    uint32_t total = booking + rust_booking;
    printf("bookings=%u seats=1\n", (unsigned)total);
    return total == 1 ? EXIT_SUCCESS : EXIT_FAILURE;
}

/* RUST
use std::sync::Barrier;
static CHECKED: Barrier = Barrier::new(2);
/// Makes both customers decide before either changes availability.
// ABI: This executable contains one definition of this symbol.
#[unsafe(no_mangle)]
pub extern "C" fn mx_seat_gate() {
    CHECKED.wait();
}
/// Returns one for a booking, without making check-and-claim atomic.
#[must_use]
// ABI: The C declaration matches these callback and return types.
#[unsafe(no_mangle)]
pub extern "C" fn mx_seat_reserve(
    available: extern "C" fn() -> u32,
    claim: extern "C" fn(),
) -> u32 {
    let open = available();
    mx_seat_gate();
    if open != 0 {
        claim();
        1
    } else {
        0
    }
}
END RUST */
