// A transfer holds the write lock across both updates, so each reader sees the same total

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static pthread_rwlock_t ledger = PTHREAD_RWLOCK_INITIALIZER;
static uint32_t balances[2] = {80, 20};

extern uint32_t total(const uint32_t *accounts);

static void *audit(void *unused) {
    (void)unused;
    if (pthread_rwlock_rdlock(&ledger)) abort();
    uint32_t observed = total(balances);
    if (pthread_rwlock_unlock(&ledger)) abort();
    if (observed != 100) abort();
    return NULL;
}

int main(void) {
    pthread_t first, second;
    if (pthread_create(&first, NULL, audit, NULL)) abort();
    if (pthread_create(&second, NULL, audit, NULL)) abort();
    if (pthread_rwlock_wrlock(&ledger)) abort();
    balances[0] -= 15;
    balances[1] += 15;
    if (pthread_rwlock_unlock(&ledger)) abort();
    if (pthread_join(first, NULL) || pthread_join(second, NULL)) abort();
    if (pthread_rwlock_destroy(&ledger)) abort();
    return balances[0] == 65 && balances[1] == 35 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// # Safety
/// The caller supplies two live initialized accounts and holds a read lock
#[unsafe(no_mangle)]
pub unsafe extern "C" fn total(accounts: *const u32) -> u32 {
    // SAFETY: the writer cannot change either balance while the lock is held
    unsafe { accounts.read().wrapping_add(accounts.add(1).read()) }
}
*/
