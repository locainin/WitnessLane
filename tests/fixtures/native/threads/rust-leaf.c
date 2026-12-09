#include <pthread.h>
#include <stddef.h>

extern void rust_step(void);

static void *worker(void *argument) {
    (void)argument;
    rust_step();
    return NULL;
}

int main(void) {
    pthread_t first;
    pthread_t second;
    if (pthread_create(&first, NULL, worker, NULL) != 0) return 1;
    if (pthread_join(first, NULL) != 0) return 2;
    if (pthread_create(&second, NULL, worker, NULL) != 0) return 3;
    if (pthread_join(second, NULL) != 0) return 4;
    return 0;
}

/*
static mut COUNTER: u32 = 0;

#[unsafe(no_mangle)]
pub extern "C" fn rust_step() {
    // SAFETY: the C caller joins each worker before starting the next
    unsafe { COUNTER = COUNTER + 1; }
}
*/
