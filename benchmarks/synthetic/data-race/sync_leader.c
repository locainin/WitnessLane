// INTENTIONAL UB: electing a leader does not order its later write before the other reader

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static uint8_t decision;
extern int elect(void);
extern void record_decision(uint8_t *choice);

static void *vote(void *unused) {
    (void)unused;
    int chosen = elect();
    if (chosen) record_decision(&decision);
    if (!chosen) (void)*(volatile uint8_t *)&decision;
    (void)elect();
    return NULL;
}

int main(void) {
    pthread_t peer;
    check(pthread_create(&peer, NULL, vote, NULL));
    vote(NULL);
    check(pthread_join(peer, NULL));
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::sync::Barrier;

static VOTE: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn elect() -> i32 {
    i32::from(VOTE.wait().is_leader())
}

/// # Safety
/// Only the elected thread may publish and readers must wait for it
#[unsafe(no_mangle)]
pub unsafe extern "C" fn record_decision(choice: *mut u8) {
    unsafe { choice.write_volatile(9) };
}
*/
