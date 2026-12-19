// A split prefix scan carries the left partial total into the right segment

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void haar_detail(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {-3, 2, 5, 6, -1, -5, 8, 4},
    {8, 4, 0, -4, -8, -4, 0, 4},
    {0, 0, 3, -1, -1, 3, 0, 0},
    {-9, 7, -5, 3, -1, 0, 6, -8},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {58, 122, 154, 671};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t complete = PTHREAD_COND_INITIALIZER;
static int ready;

static void scan_pair(int offset) {
    haar_detail(blocks[offset], &actual[offset]);
    haar_detail(blocks[offset + 1], &actual[offset + 1]);
    actual[offset + 1] += actual[offset];
}

static void *scan_right(void *unused) {
    (void)unused;
    scan_pair(2);
    // The carry is needed only after both local prefixes are complete
    check(pthread_mutex_lock(&gate));
    while (!ready) check(pthread_cond_wait(&complete, &gate));
    int32_t carry = actual[1];
    check(pthread_mutex_unlock(&gate));
    actual[2] += carry;
    actual[3] += carry;
    return NULL;
}

int main(void) {
    pthread_t right;
    check(pthread_create(&right, NULL, scan_right, NULL));
    scan_pair(0);
    check(pthread_mutex_lock(&gate));
    ready = 1;
    check(pthread_cond_signal(&complete));
    check(pthread_mutex_unlock(&gate));
    check(pthread_join(right, NULL));
    check(pthread_cond_destroy(&complete));
    check(pthread_mutex_destroy(&gate));
    verify();
}

// Rust code
/*
/// Sum squared differences of adjacent pairs for unscaled Haar detail energy
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn haar_detail(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let detail = x
        .chunks_exact(2)
        .map(|pair| (pair[0] - pair[1]).pow(2))
        .sum();
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(detail) };
}
*/
