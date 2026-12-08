// C allocates an array, Rust FFI returns a pointer to an interior element, and C frees that interior pointer
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct { int32_t *data; } Box;

extern int32_t *rust_offset_element(int32_t *base, size_t index);

static void stop_after_abort(int sig) {
    (void)sig;
    _Exit(EXIT_SUCCESS);
}

static void destroy_ptr(void *p) {
    free(p);
}

int main(void) {
    if (signal(SIGABRT, stop_after_abort) == SIG_ERR) return EXIT_FAILURE;
    Box b;
    b.data = (int32_t *)malloc(8 * sizeof(int32_t));
    if (!b.data) return EXIT_FAILURE;
    int32_t *interior = rust_offset_element(b.data, 3);
    // INTENTIONAL UB: interior points 12 bytes past the heap allocation base
    destroy_ptr(interior);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_offset_element(base: *mut i32, index: usize) -> *mut i32 {
    if base.is_null() {
        return std::ptr::null_mut();
    }
    let elem = unsafe { base.add(index) };
    unsafe { *elem = 55 };
    elem
}
*/
