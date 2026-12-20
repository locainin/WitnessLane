// Workers take distinct batches from opposite ends but reuse one temporary output

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void clip_error(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {-3, 2, 5, 6, -1, -5, 8, 4},
    {8, 4, 0, -4, -8, -4, 0, 4},
    {0, 0, 3, -1, -1, 3, 0, 0},
    {-9, 7, -5, 3, -1, 0, 6, -8},
};

static void check(int status) {
    if (status) abort();
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static int front = 0, back = 4;
static int32_t scratch;

static void *consume(void *arg) {
    int from_back = *(int *)arg;
    int jobs[2];
    // Each worker reserves two jobs before releasing the deque lock
    check(pthread_mutex_lock(&gate));
    for (int i = 0; i < 2; ++i) jobs[i] = from_back ? --back : front++;
    check(pthread_mutex_unlock(&gate));

    int64_t sum = 0;
    for (int i = 0; i < 2; ++i) {
        // INTENTIONAL UB: the deque lock does not protect the shared scratch cell
        clip_error(blocks[jobs[i]], &scratch);
        sum += scratch;
    }
    volatile int64_t report = sum;
    (void)report;
    return NULL;
}

int main(void) {
    pthread_t worker;
    int first = 0, last = 1;
    check(pthread_create(&worker, NULL, consume, &first));
    consume(&last);
    check(pthread_join(worker, NULL));
    check(pthread_mutex_destroy(&gate));
}

// Rust code
/*
/// Accumulate distortion from symmetric clipping at amplitude four
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn clip_error(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let error = x.iter().map(|&v| (v - v.clamp(-4, 4)).abs()).sum();
    // The caller must synchronize access to the output slot
    unsafe { out.write(error) };
}
*/
