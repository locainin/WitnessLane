#define _POSIX_C_SOURCE 200809L
#define GUARD_TICKET 1
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static pthread_barrier_t start;
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static uint32_t dispatch_ticket;
extern void stamp_ticket(uint32_t *ticket);

void meet_at_start(void) {
    int status = pthread_barrier_wait(&start);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

void enter_gate(void) {
    if (GUARD_TICKET && pthread_mutex_lock(&gate) != 0) abort();
}

void leave_gate(void) {
    if (GUARD_TICKET && pthread_mutex_unlock(&gate) != 0) abort();
}

static void *dispatch(void *unused) {
    (void)unused;
    meet_at_start();
    enter_gate();
    dispatch_ticket = 17;
    leave_gate();
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_barrier_init(&start, NULL, 2) != 0) abort();
    if (pthread_create(&worker, NULL, dispatch, NULL) != 0) abort();
    stamp_ticket(&dispatch_ticket);
    if (pthread_join(worker, NULL) != 0) abort();
    return pthread_barrier_destroy(&start) != 0;
}

/*
unsafe extern "C" {
    fn meet_at_start();
    fn enter_gate();
    fn leave_gate();
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn stamp_ticket(ticket: *mut u32) {
    unsafe {
        meet_at_start();
        enter_gate();
        *ticket = 38;
        leave_gate();
    }
}
*/
