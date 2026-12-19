// Either thread can initialize the table, and both must see the published result
#include <pthread.h>
#include <stdlib.h>

static pthread_once_t ready = PTHREAD_ONCE_INIT;
static unsigned table[2];
extern void populate(unsigned *entries);

static void initialize(void) {
    populate(table);
}

static void *lookup(void *unused) {
    (void)unused;
    if (pthread_once(&ready, initialize) || table[1] != 21) abort();
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, lookup, NULL)) abort();
    lookup(NULL);
    return pthread_join(worker, NULL);
}

// Rust code
/*
/// # Safety
/// The initializer owns two live entries until it returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn populate(entries: *mut u32) {
    // SAFETY: the caller provides an exclusive borrow for initialization
    unsafe { entries.add(1).write(21) };
}
*/
