unsafe extern "C" {
    fn c_make_buf() -> *mut u32;
    fn c_drop_buf(p: *mut u32);
}

struct Holder { ptr: *mut u32 }

fn main() {
    let h = Holder { ptr: unsafe { c_make_buf() } };
    unsafe { c_drop_buf(h.ptr); }
    let v = unsafe { std::ptr::read_volatile(h.ptr) };
    println!("v={v}");
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t *c_make_buf(void) {
    uint32_t *p = (uint32_t *)malloc(sizeof(uint32_t));
    if (p) *p = 99;
    return p;
}

void c_drop_buf(uint32_t *p) {
    free(p);
}
*/
