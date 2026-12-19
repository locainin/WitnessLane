// Every dispatch ticket belongs to one worker, and joins publish the finished slots

#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

static atomic_uint next_ticket;
static uint32_t labels[3];

extern void issue_label(uint32_t *slot, uint32_t ticket);

static void *dispatch(void *unused) {
    (void)unused;
    // Relaxed ordering suffices for uniqueness because no worker reads another label
    unsigned ticket = atomic_fetch_add_explicit(&next_ticket, 1, memory_order_relaxed);
    if (ticket >= 3) abort();
    issue_label(&labels[ticket], ticket);
    return NULL;
}

int main(void) {
    pthread_t first, second;
    if (pthread_create(&first, NULL, dispatch, NULL)) abort();
    if (pthread_create(&second, NULL, dispatch, NULL)) abort();
    dispatch(NULL);
    if (pthread_join(first, NULL) || pthread_join(second, NULL)) abort();
    return labels[0] == 100 && labels[1] == 110 && labels[2] == 120 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// # Safety
/// The ticket owner supplies exclusive access to one live label
#[unsafe(no_mangle)]
pub unsafe extern "C" fn issue_label(slot: *mut u32, ticket: u32) {
    // SAFETY: the dispatcher assigns a unique initialized slot to each caller
    unsafe { slot.write(100 + ticket * 10) };
}
*/
