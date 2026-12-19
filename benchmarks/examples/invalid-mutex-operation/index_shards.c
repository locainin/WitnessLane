// The last index writer tries to release the publisher’s snapshot

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t snapshot, progress;
static int completed;
extern int indexed_terms(int mask);

int write_shard(int mask) {
    int count = indexed_terms(mask);
    check(pthread_mutex_lock(&progress));
    ++completed;
    // Arrival order varies, but exactly one worker observes completion
    if (completed == 2 && pthread_mutex_unlock(&snapshot) != EPERM) abort();
    check(pthread_mutex_unlock(&progress));
    return count;
}

static void *index_mask(void *arg) {
    int *mask = arg;
    *mask = write_shard(*mask);
    return NULL;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&snapshot, &attr));
    check(pthread_mutex_init(&progress, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&snapshot));

    pthread_t writers[2];
    int shards[] = {0x33, 0x19};
    for (size_t i = 0; i < 2; ++i)
        check(pthread_create(&writers[i], NULL, index_mask, &shards[i]));
    for (size_t i = 0; i < 2; ++i) check(pthread_join(writers[i], NULL));
    if (shards[0] != 4 || shards[1] != 3) abort();

    if (completed != 2) abort();
    check(pthread_mutex_unlock(&snapshot));
    check(pthread_mutex_destroy(&progress));
    check(pthread_mutex_destroy(&snapshot));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn indexed_terms(mask: c_int) -> c_int {
    (mask as u32).count_ones() as c_int
}
*/
