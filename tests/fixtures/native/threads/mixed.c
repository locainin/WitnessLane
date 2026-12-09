#include <pthread.h>
#include <stdint.h>
#include <stdio.h>

static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;
static uint32_t shared = 0;
extern void rust_add(uint32_t *address);

static void *increment(void *unused) {
    (void)unused;
    pthread_mutex_lock(&guard);
    uint32_t before = shared;
    shared = before + 1;
    pthread_mutex_unlock(&guard);
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, increment, NULL) != 0) return 2;
    pthread_mutex_lock(&guard);
    rust_add(&shared);
    pthread_mutex_unlock(&guard);
    if (pthread_join(worker, NULL) != 0) return 3;
    printf("final=%u\n", shared);
    return shared == 11 ? 0 : 1;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_add(address: *mut u32) {
    let before = unsafe { *address };
    unsafe { *address = before + 10; }
}
*/
