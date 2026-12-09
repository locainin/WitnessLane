static mut RUST_METER: u32 = 49;

unsafe extern "C" {
    fn run_measurements() -> i32;
    fn read_native_meter() -> u32;
}

/// Advances the meter while the caller holds exclusive access
///
/// # Safety
/// Calls must not overlap other access to the meter
#[unsafe(no_mangle)]
pub unsafe extern "C" fn advance_meter() {
    // SAFETY: the C runner joins each worker before creating the next
    unsafe {
        RUST_METER += 5;
    }
}

fn main() {
    // SAFETY: initialization precedes worker creation
    unsafe {
        RUST_METER = 50;
    }
    // SAFETY: the C runner returns after joining each worker
    let status = unsafe { run_measurements() };
    if status != 0 {
        std::process::exit(status);
    }
    // SAFETY: the runner completed both joins before this read
    let (c_meter, rust_meter) = unsafe { (read_native_meter(), RUST_METER) };
    println!("joined={c_meter}:{rust_meter}");
    if c_meter != 32 || rust_meter != 60 {
        std::process::exit(5);
    }
}

/* C
#include <pthread.h>
#include <stdint.h>

static uint32_t c_meter = 29;
extern void advance_meter(void);

static void *measure(void *unused) {
    (void)unused;
    c_meter += 1;
    advance_meter();
    return NULL;
}

int run_measurements(void) {
    pthread_t first;
    pthread_t second;
    c_meter = 30;
    // Each join completes before the next worker or the caller reads
    if (pthread_create(&first, NULL, measure, NULL) != 0) return 1;
    if (pthread_join(first, NULL) != 0) return 2;
    if (pthread_create(&second, NULL, measure, NULL) != 0) return 3;
    if (pthread_join(second, NULL) != 0) return 4;
    return 0;
}

uint32_t read_native_meter(void) {
    return c_meter;
}
END C */
