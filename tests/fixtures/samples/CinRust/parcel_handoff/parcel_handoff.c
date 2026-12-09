// Two parcels are processed concurrently with separate storage
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

static uint32_t incoming = 11;
static uint32_t outgoing = 31;

extern void parcel_adjust(uint32_t *amount);

static void check(int status) {
    if (status != 0) abort();
}

static void *process_incoming(void *unused) {
    (void)unused;
    uint32_t before = incoming;
    incoming = before + 4;
    // Only this worker accesses incoming until main joins it
    parcel_adjust(&incoming);
    return NULL;
}

int main(void) {
    pthread_t worker;
    check(pthread_create(&worker, NULL, process_incoming, NULL));
    uint32_t before = outgoing;
    outgoing = before + 2;
    check(pthread_join(worker, NULL));
    // The worker has finished before the second pointer is passed
    parcel_adjust(&outgoing);
    printf("incoming=%u outgoing=%u\n", incoming, outgoing);
    return incoming == 25 && outgoing == 43 ? 0 : 1;
}

/*
#[unsafe(no_mangle)]
/// # Safety
/// `amount` must be valid, aligned, and exclusively accessible until the call ends
pub unsafe extern "C" fn parcel_adjust(amount: *mut u32) {
    // The caller supplies one valid, exclusive field for the duration of the call
    unsafe {
        let before = *amount;
        *amount = before + 10;
    }
}
*/
