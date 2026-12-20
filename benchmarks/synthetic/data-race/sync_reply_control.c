// The second meeting orders the reply before the worker checks it

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static uint32_t message;
extern void exchange_phase(void);
extern uint32_t read_reply(const uint32_t *slot);

static void *send_request(void *unused) {
    (void)unused;
    message = 20;
    exchange_phase();
    exchange_phase();
    if (read_reply(&message) != 21) abort();
    return NULL;
}

int main(void) {
    pthread_t sender;
    check(pthread_create(&sender, NULL, send_request, NULL));
    exchange_phase();
    ++message;
    exchange_phase();
    check(pthread_join(sender, NULL));
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::sync::Barrier;

static EXCHANGE: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn exchange_phase() {
    EXCHANGE.wait();
}

/// # Safety
/// The C sender must supply its live message after the reply is ready
#[unsafe(no_mangle)]
pub unsafe extern "C" fn read_reply(slot: *const u32) -> u32 {
    unsafe { slot.read_volatile() }
}
*/
