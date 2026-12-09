static mut COUNTER: u32 = 0;

unsafe extern "C" {
    fn run_workers() -> i32;
    fn native_totals_match() -> i32;
}

#[unsafe(no_mangle)]
pub extern "C" fn rust_step() {
    // SAFETY: the C runner joins each worker before starting another
    unsafe { COUNTER += 1; }
}

fn main() {
    // SAFETY: initialization finishes before either worker starts
    unsafe { COUNTER = 0; }
    // SAFETY: the C runner joins both workers before returning
    let succeeded = unsafe { run_workers() == 0 && native_totals_match() != 0 && COUNTER == 2 };
    if !succeeded { std::process::exit(1); }
}

/* C
#include <pthread.h>
#include <stdint.h>

struct totals { uint32_t left; uint32_t right; };
static struct totals totals = { 10, 20 };
extern void rust_step(void);

static void *worker(void *unused) {
    (void)unused;
    totals.left += 1;
    totals.right += 2;
    rust_step();
    return NULL;
}

int run_workers(void) {
    pthread_t first;
    pthread_t second;
    totals.left = 10;
    totals.right = 20;
    // Only one worker can use the globals at a time
    if (pthread_create(&first, NULL, worker, NULL) != 0) return 1;
    if (pthread_join(first, NULL) != 0) return 2;
    if (pthread_create(&second, NULL, worker, NULL) != 0) return 3;
    if (pthread_join(second, NULL) != 0) return 4;
    return 0;
}

int native_totals_match(void) {
    return totals.left == 12 && totals.right == 24;
}
END C */
