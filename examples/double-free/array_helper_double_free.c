// C passes an array element through Rust FFI and then double-frees that slot via a helper
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

extern int32_t rust_touch_slot(int32_t *slot);

static void stop_after_abort(int sig) {
    (void)sig;
    _Exit(EXIT_SUCCESS);
}

static void release_slot(int32_t **arr, int idx) {
    free(arr[idx]);
}

int main(void) {
    if (signal(SIGABRT, stop_after_abort) == SIG_ERR) return EXIT_FAILURE;
    int32_t *slots[2];
    slots[0] = (int32_t *)malloc(sizeof(int32_t));
    slots[1] = (int32_t *)malloc(sizeof(int32_t));
    if (!slots[0] || !slots[1]) return EXIT_FAILURE;
    *slots[0] = 1;
    *slots[1] = 2;
    if (rust_touch_slot(slots[1]) == 0) return EXIT_FAILURE;
    release_slot(slots, 1);
    // INTENTIONAL UB: second free of the same array slot
    release_slot(slots, 1);
    free(slots[0]);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_touch_slot(slot: *mut i32) -> i32 {
    if slot.is_null() {
        return 0;
    }
    let next = unsafe { *slot }.wrapping_add(10);
    unsafe { *slot = next };
    next
}
*/
