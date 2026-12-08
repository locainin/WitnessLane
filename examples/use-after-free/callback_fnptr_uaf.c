// C frees heap memory via a function-pointer callback and Rust FFI reads the dangling pointer
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

typedef void (*free_cb)(void *);

extern int32_t rust_read_freed(const int32_t *p);

static void invoke_cleanup(free_cb cb, void *p) {
    cb(p);
}

int main(void) {
    int32_t *p = (int32_t *)malloc(sizeof(*p));
    if (!p) return EXIT_FAILURE;
    *p = 123;
    invoke_cleanup(free, p);
    int32_t v = rust_read_freed(p);
    printf("v=%d\n", (int)v);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_read_freed(p: *const i32) -> i32 {
    if p.is_null() {
        return 0;
    }
    unsafe { p.read_volatile() }
}
*/
