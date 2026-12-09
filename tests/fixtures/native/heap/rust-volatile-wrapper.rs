use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
}

fn main() {
    // SAFETY: the live allocation remains aligned and is released after the read
    unsafe {
        let pointer = malloc(size_of::<u64>()).cast::<u64>();
        if pointer as usize == 0 {
            std::process::exit(2);
        }
        core::ptr::write_volatile(pointer, 37);
        let observed = core::ptr::read_volatile(pointer);
        free(pointer.cast());
        assert_eq!(observed, 37);
    }
}
