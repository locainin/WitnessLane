struct __WitnessLaneGlobalAlloc;
unsafe extern "C" {
    fn __wl_rust_global_alloc(address: u64, size: u64, alignment: u64);
    fn __wl_rust_global_realloc_attempt(address: u64, old_size: u64, alignment: u64) -> u64;
    fn __wl_rust_global_realloc_result(attempt_sequence: u64, old_address: u64, new_address: u64, new_size: u64, alignment: u64);
    fn __wl_rust_global_dealloc_attempt(address: u64, size: u64, alignment: u64) -> u64;
    fn __wl_rust_global_dealloc_complete(attempt_sequence: u64);
    fn __wl_rust_alloc_guard_enter();
    fn __wl_rust_alloc_guard_leave();
    fn __wl_rust_quarantine_dealloc(address: u64, size: u64) -> i32;
}
unsafe impl std::alloc::GlobalAlloc for __WitnessLaneGlobalAlloc {
    unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {
        // SAFETY: enters/leaves the thread-local observer reentrancy guard around System.alloc
        unsafe { __wl_rust_alloc_guard_enter(); }
        let ptr = unsafe { std::alloc::System.alloc(layout) };
        unsafe { __wl_rust_alloc_guard_leave(); }
        if !ptr.is_null() {
            unsafe { __wl_rust_global_alloc(ptr.addr() as u64, layout.size() as u64, layout.align() as u64); }
        }
        ptr
    }
    unsafe fn alloc_zeroed(&self, layout: std::alloc::Layout) -> *mut u8 {
        // SAFETY: enters/leaves the thread-local observer reentrancy guard around System.alloc_zeroed
        unsafe { __wl_rust_alloc_guard_enter(); }
        let ptr = unsafe { std::alloc::System.alloc_zeroed(layout) };
        unsafe { __wl_rust_alloc_guard_leave(); }
        if !ptr.is_null() {
            unsafe { __wl_rust_global_alloc(ptr.addr() as u64, layout.size() as u64, layout.align() as u64); }
        }
        ptr
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: std::alloc::Layout, new_size: usize) -> *mut u8 {
        // Instrumentation policy: reallocations with old size <= 256 KiB force fresh allocation + copy +
        // quarantine of the old pointer (preserving layout.align()) so stale-alias UAFs remain observable;
        // this intentionally differs from native in-place realloc while preserving OOM retention semantics.
        // SAFETY: forwards caller-guaranteed layout/ptr to System and quarantines moved old buffers
        let attempt = if !ptr.is_null() && new_size > 0 {
            unsafe { __wl_rust_global_realloc_attempt(ptr.addr() as u64, layout.size() as u64, layout.align() as u64) }
        } else {
            0
        };
        let moving = !ptr.is_null() && new_size > 0 && layout.size() > 0 && layout.size() <= 256 * 1024;
        let next = if moving {
            match std::alloc::Layout::from_size_align(new_size, layout.align()) {
                Ok(new_layout) => {
                    unsafe { __wl_rust_alloc_guard_enter(); }
                    let fresh = unsafe { std::alloc::System.alloc(new_layout) };
                    unsafe { __wl_rust_alloc_guard_leave(); }
                    if !fresh.is_null() {
                        let copy_len = if layout.size() < new_size { layout.size() } else { new_size };
                        unsafe { std::ptr::copy_nonoverlapping(ptr, fresh, copy_len); }
                    }
                    fresh
                }
                Err(_) => std::ptr::null_mut(),
            }
        } else {
            unsafe { __wl_rust_alloc_guard_enter(); }
            let resized = unsafe { std::alloc::System.realloc(ptr, layout, new_size) };
            unsafe { __wl_rust_alloc_guard_leave(); }
            resized
        };
        unsafe {
            __wl_rust_global_realloc_result(
                attempt,
                ptr.addr() as u64,
                next.addr() as u64,
                new_size as u64,
                layout.align() as u64,
            );
        }
        if moving && !next.is_null() {
            if unsafe { __wl_rust_quarantine_dealloc(ptr.addr() as u64, layout.size() as u64) } == 0 {
                unsafe { __wl_rust_alloc_guard_enter(); }
                unsafe { std::alloc::System.dealloc(ptr, layout) };
                unsafe { __wl_rust_alloc_guard_leave(); }
            }
        }
        next
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: std::alloc::Layout) {
        // SAFETY: quarantined allocations remain unfreed until evicted via libc free
        let attempt = if !ptr.is_null() {
            unsafe { __wl_rust_global_dealloc_attempt(ptr.addr() as u64, layout.size() as u64, layout.align() as u64) }
        } else {
            0
        };
        let quarantined = if !ptr.is_null() {
            unsafe { __wl_rust_quarantine_dealloc(ptr.addr() as u64, layout.size() as u64) != 0 }
        } else {
            false
        };
        if !quarantined {
            unsafe { __wl_rust_alloc_guard_enter(); }
            unsafe { std::alloc::System.dealloc(ptr, layout) };
            unsafe { __wl_rust_alloc_guard_leave(); }
        }
        if attempt != 0 {
            unsafe { __wl_rust_global_dealloc_complete(attempt); }
        }
    }
}
#[global_allocator]
static __WITNESSLANE_GLOBAL_ALLOC: __WitnessLaneGlobalAlloc = __WitnessLaneGlobalAlloc;
