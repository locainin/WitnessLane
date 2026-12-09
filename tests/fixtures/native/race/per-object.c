#include <pthread.h>
#include <stdint.h>

struct totals { uint32_t left; uint32_t right; };
static struct totals totals = { 10, 20 };
static pthread_mutex_t left_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t right_lock = PTHREAD_MUTEX_INITIALIZER;
extern void rust_left(void);
extern void rust_right(void);
extern int rust_totals_match(void);

static void update_left(void) {
    pthread_mutex_lock(&left_lock);
    totals.left += 1;
    rust_left();
    pthread_mutex_unlock(&left_lock);
}

static void update_right(void) {
    pthread_mutex_lock(&right_lock);
    totals.right += 2;
    rust_right();
    pthread_mutex_unlock(&right_lock);
}

static void *left_first(void *unused) {
    (void)unused;
    update_left();
    update_right();
    return NULL;
}

static void *right_first(void *unused) {
    (void)unused;
    update_right();
    update_left();
    return NULL;
}

int main(void) {
    pthread_t first;
    pthread_t second;
    if (pthread_create(&first, NULL, left_first, NULL) != 0) return 1;
    if (pthread_create(&second, NULL, right_first, NULL) != 0) return 2;
    if (pthread_join(first, NULL) != 0) return 3;
    if (pthread_join(second, NULL) != 0) return 4;
    return totals.left != 12 || totals.right != 24 || !rust_totals_match();
}

/*
static mut LEFT: u32 = 0;
static mut RIGHT: u32 = 0;

#[unsafe(no_mangle)]
pub extern "C" fn rust_left() {
    // SAFETY: all worker access to LEFT holds left_lock
    unsafe { LEFT += 1; }
}

#[unsafe(no_mangle)]
pub extern "C" fn rust_right() {
    // SAFETY: all worker access to RIGHT holds right_lock
    unsafe { RIGHT += 1; }
}

#[unsafe(no_mangle)]
pub extern "C" fn rust_totals_match() -> i32 {
    // SAFETY: the caller reads after both workers have joined
    unsafe { (LEFT == 2 && RIGHT == 2) as i32 }
}
*/
