//! C compacts repeated cleanup requests into a prefix of unique owners

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn compact(requests: *mut *mut c_void, len: usize) -> usize;
}

fn main() {
    // SAFETY: all entries remain live while C compacts the writable array
    unsafe {
        let first = malloc(8);
        let second = malloc(4);
        assert!(!first.is_null() && !second.is_null());
        let mut requests = [first, first, second, second];
        let count = compact(requests.as_mut_ptr(), requests.len());
        assert_eq!(count, 2);
        assert_eq!(requests[..count], [first, second]);

        // Only the compacted prefix owns allocations
        for &owner in &requests[..count] {
            free(owner);
        }
    }
}

// C code
/*
#include <stddef.h>

size_t compact(void **requests, size_t len) {
    size_t count = 0;
    for (size_t i = 0; i < len; ++i) {
        size_t j = 0;
        while (j < count && requests[j] != requests[i]) ++j;
        if (j == count) requests[count++] = requests[i];
    }
    return count;
}
*/
