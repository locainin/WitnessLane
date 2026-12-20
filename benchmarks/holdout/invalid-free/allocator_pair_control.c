// C combines two heap values and routes each back to its original allocator

#include <stdint.h>
#include <stdlib.h>

extern uint32_t *boxed_value(uint32_t initial);
extern void drop_value(uint32_t *owned);

int main(void) {
    uint32_t *local = malloc(sizeof *local);
    if (!local) abort();
    *local = 18;
    uint32_t *foreign = boxed_value(24);
    *local += *foreign;

    // Only Rust can reconstruct the box and drop its contents
    drop_value(foreign);
    if (*local != 42) abort();
    free(local);
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn boxed_value(initial: u32) -> *mut u32 {
    Box::into_raw(Box::new(initial))
}

/// # Safety
/// The caller returns a unique live pointer created by boxed_value exactly once
#[unsafe(no_mangle)]
pub unsafe extern "C" fn drop_value(owned: *mut u32) {
    // SAFETY: owned retains its original type and allocation base
    drop(unsafe { Box::from_raw(owned) });
}
*/
