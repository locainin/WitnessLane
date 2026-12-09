// Exercise synchronized wide shared fields
// Supply a Rust entry and C dispatch functions
// Retain original source locations for observer tests
#[repr(C)]
struct Shipment {
    inbound: u64,
    outbound: u64,
}

unsafe extern "C" {
    fn run_dispatch(inbound: *mut u64, outbound: *mut u64) -> i32;
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn foreign_adjust(amount: *mut u64) {
    let previous = unsafe { *amount };
    unsafe { *amount = previous + 13; }
}

fn main() {
    let mut items = Shipment { inbound: 100000000000003, outbound: 900000000000005 };
    let status = unsafe { run_dispatch(&raw mut items.inbound, &raw mut items.outbound) };
    println!("inbound={} outbound={}", items.inbound, items.outbound);
    assert_eq!(status, 0);
    assert_eq!(items.inbound, 100000000000023);
    assert_eq!(items.outbound, 900000000000025);
}

/*
#include <pthread.h>
#include <stdint.h>

extern void foreign_adjust(uint64_t *amount);
static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;

struct dispatch_args {
    uint64_t *inbound;
    uint64_t *outbound;
};

static void adjust_native(uint64_t *amount) {
    uint64_t previous = *amount;
    *amount = previous + UINT64_C(7);
}

static void *dispatch(void *argument) {
    struct dispatch_args *items = argument;
    pthread_mutex_lock(&guard);
    adjust_native(items->inbound);
    adjust_native(items->outbound);
    pthread_mutex_unlock(&guard);
    return NULL;
}

int run_dispatch(uint64_t *inbound, uint64_t *outbound) {
    struct dispatch_args items = { inbound, outbound };
    pthread_t worker;
    if (pthread_create(&worker, NULL, dispatch, &items) != 0) return 2;
    pthread_mutex_lock(&guard);
    foreign_adjust(inbound);
    foreign_adjust(outbound);
    pthread_mutex_unlock(&guard);
    if (pthread_join(worker, NULL) != 0) return 3;
    return 0;
}
*/
