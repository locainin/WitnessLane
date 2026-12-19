// A writer can run on either side of the reader, never during its call
#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

static pthread_rwlock_t guard = PTHREAD_RWLOCK_INITIALIZER;
static unsigned count;
extern unsigned sample(const unsigned *value);

static void *reader(void *unused) {
    (void)unused;
    if (pthread_rwlock_rdlock(&guard)) abort();
    unsigned value = sample(&count);
    if (pthread_rwlock_unlock(&guard) || value > 1) abort();
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, reader, NULL)) abort();
    if (pthread_rwlock_wrlock(&guard)) abort();
    ++count;
    if (pthread_rwlock_unlock(&guard) || pthread_join(worker, NULL)) abort();
    return pthread_rwlock_destroy(&guard);
}

// Rust code
/*
/// # Safety
/// The reader holds the shared lock on an initialized counter
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sample(value: *const u32) -> u32 {
    // SAFETY: the caller keeps the counter readable throughout the call
    unsafe { value.read() }
}
*/
