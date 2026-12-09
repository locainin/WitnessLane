struct __WitnessLaneGlobalAlloc;
unsafe extern "C" {
    fn __wl_rust_untracked_alloc_sized(address: u64, size: u64);
    fn __wl_rust_untracked_dealloc(address: u64);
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
        if !ptr.is_null() { unsafe { __wl_rust_untracked_alloc_sized(ptr.addr() as u64, layout.size() as u64); } }
        ptr
    }
    unsafe fn alloc_zeroed(&self, layout: std::alloc::Layout) -> *mut u8 {
        // SAFETY: enters/leaves the thread-local observer reentrancy guard around System.alloc_zeroed
        unsafe { __wl_rust_alloc_guard_enter(); }
        let ptr = unsafe { std::alloc::System.alloc_zeroed(layout) };
        unsafe { __wl_rust_alloc_guard_leave(); }
        if !ptr.is_null() { unsafe { __wl_rust_untracked_alloc_sized(ptr.addr() as u64, layout.size() as u64); } }
        ptr
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: std::alloc::Layout, new_size: usize) -> *mut u8 {
        // SAFETY: forwards caller-guaranteed layout/ptr to System.realloc; only retire ptr on success
        unsafe { __wl_rust_alloc_guard_enter(); }
        let next = unsafe { std::alloc::System.realloc(ptr, layout, new_size) };
        unsafe { __wl_rust_alloc_guard_leave(); }
        if !next.is_null() {
            if !ptr.is_null() && next != ptr {
                unsafe { __wl_rust_untracked_dealloc(ptr.addr() as u64); }
            }
            unsafe { __wl_rust_untracked_alloc_sized(next.addr() as u64, new_size as u64); }
        }
        next
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: std::alloc::Layout) {
        // SAFETY: quarantined allocations remain unfreed until evicted via libc free
        if !ptr.is_null() {
            if unsafe { __wl_rust_quarantine_dealloc(ptr.addr() as u64, layout.size() as u64) } != 0 {
                return;
            }
        }
        unsafe { __wl_rust_alloc_guard_enter(); }
        unsafe { std::alloc::System.dealloc(ptr, layout) };
        unsafe { __wl_rust_alloc_guard_leave(); }
    }
}
#[global_allocator]
static __WITNESSLANE_GLOBAL_ALLOC: __WitnessLaneGlobalAlloc = __WitnessLaneGlobalAlloc;
