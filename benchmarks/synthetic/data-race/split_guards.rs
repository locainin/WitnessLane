//! Unrelated mutexes protect the same slot
//! INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge

use std::ptr;
use std::thread;

static mut SLOTS: [u32; 4] = [0; 4];

unsafe extern "C" {
    fn peer_access(base: *mut u32);
    safe fn local_lock();
    safe fn local_unlock();
}

fn main() {
    let first = thread::spawn(|| {
        // INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge
        unsafe { peer_access(ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1)) };
    });
    local_lock();
    // INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge
    unsafe { ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1).write_volatile(29) };
    local_unlock();
    first.join().expect("first worker failed");
}

// C code
/*
#include <stdint.h>
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t primary = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t secondary = PTHREAD_MUTEX_INITIALIZER;

static void require_success(int status) {
    if (status != 0) abort();
}

void local_lock(void) {
    require_success(pthread_mutex_lock(&primary));
}

void local_unlock(void) {
    require_success(pthread_mutex_unlock(&primary));
}

void peer_access(uint32_t *base) {
    require_success(pthread_mutex_lock(&secondary));
    volatile uint32_t *slot = &base[0];
    *slot = 17;
    require_success(pthread_mutex_unlock(&secondary));
}
*/
