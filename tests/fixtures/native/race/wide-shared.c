#include <inttypes.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>

struct shipment {
    uint64_t inbound;
    uint64_t outbound;
};

static struct shipment items = { UINT64_C(100000000000003), UINT64_C(900000000000005) };
static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;
extern void foreign_adjust(uint64_t *amount);

static void adjust_native(uint64_t *amount) {
    uint64_t previous = *amount;
    *amount = previous + UINT64_C(7);
}

static void *dispatch(void *argument) {
    (void)argument;
    pthread_mutex_lock(&guard);
    adjust_native(&items.inbound);
    adjust_native(&items.outbound);
    pthread_mutex_unlock(&guard);
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, dispatch, NULL) != 0) return 2;
    pthread_mutex_lock(&guard);
    foreign_adjust(&items.inbound);
    foreign_adjust(&items.outbound);
    pthread_mutex_unlock(&guard);
    if (pthread_join(worker, NULL) != 0) return 3;
    printf("inbound=%" PRIu64 " outbound=%" PRIu64 "\n", items.inbound, items.outbound);
    return items.inbound == UINT64_C(100000000000023) &&
           items.outbound == UINT64_C(900000000000025) ? 0 : 1;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn foreign_adjust(amount: *mut u64) {
    let previous = unsafe { *amount };
    unsafe { *amount = previous + 13; }
}
*/
