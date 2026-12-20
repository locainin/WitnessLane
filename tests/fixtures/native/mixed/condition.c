// A condition wait must pass the mutex to the worker and reacquire it before reading
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t complete = PTHREAD_COND_INITIALIZER;
static unsigned value;
static int ready;
extern void finish(unsigned *slot);

static void *worker(void *unused) {
    (void)unused;
    if (pthread_mutex_lock(&gate)) abort();
    finish(&value);
    ready = 1;
    if (pthread_cond_signal(&complete)) abort();
    if (pthread_mutex_unlock(&gate)) abort();
    return NULL;
}

int main(void) {
    pthread_t thread;
    // Holding the gate across creation forces the worker to wait for the first handoff
    if (pthread_mutex_lock(&gate)) abort();
    if (pthread_create(&thread, NULL, worker, NULL)) abort();
    value = 40;
    while (!ready) {
        if (pthread_cond_wait(&complete, &gate)) abort();
    }
    // Read before joining so the wait must establish the return handoff
    if (value != 42) abort();
    if (pthread_mutex_unlock(&gate)) abort();
    if (pthread_join(thread, NULL)) abort();
    if (pthread_cond_destroy(&complete)) abort();
    return pthread_mutex_destroy(&gate);
}

// Rust code
/*
/// # Safety
/// The caller holds the gate and supplies an initialized, writable value
#[unsafe(no_mangle)]
pub unsafe extern "C" fn finish(slot: *mut u32) {
    // SAFETY: the mutex grants exclusive access until this call returns
    unsafe { *slot += 2 };
}
*/
