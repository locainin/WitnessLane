// One mutex protects both the mailbox and its ready predicate

#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t delivered = PTHREAD_COND_INITIALIZER;
static bool ready;
static uint32_t message;

extern void fill_message(uint32_t *slot);

static void *receive(void *unused) {
    (void)unused;
    if (pthread_mutex_lock(&gate)) abort();
    // An early notification or a spurious wakeup cannot bypass the predicate
    while (!ready) {
        if (pthread_cond_wait(&delivered, &gate)) abort();
    }
    message += 7;
    if (pthread_mutex_unlock(&gate)) abort();
    return NULL;
}

int main(void) {
    pthread_t receiver;
    if (pthread_create(&receiver, NULL, receive, NULL)) abort();
    if (pthread_mutex_lock(&gate)) abort();
    fill_message(&message);
    ready = true;
    if (pthread_cond_signal(&delivered)) abort();
    if (pthread_mutex_unlock(&gate)) abort();
    if (pthread_join(receiver, NULL)) abort();
    if (pthread_cond_destroy(&delivered) || pthread_mutex_destroy(&gate)) abort();
    return message == 49 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// # Safety
/// The caller must hold the mailbox lock and supply a live slot
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fill_message(slot: *mut u32) {
    // SAFETY: the sender owns the mutex until the predicate has been set
    unsafe { slot.write(42) };
}
*/
