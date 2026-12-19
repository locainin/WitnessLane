// The requester reuses one result cell after each acknowledged operation

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void retransmission(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {6, 2, 3, 6, 9, 2, 1, 3},
    {1, 2, 3, 4, 5, 6, 7, 8},
    {7, 7, 8, 9, 1, 2, 3, 6},
    {9, 4, 2, 5, 1, 8, 7, 4},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {4, 0, 2, 8};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int request = -1;
static int32_t answer;

static void *serve(void *unused) {
    (void)unused;
    check(pthread_mutex_lock(&gate));
    for (int i = 0; i < 4; ++i) {
        while (request < 0) check(pthread_cond_wait(&changed, &gate));
        retransmission(blocks[request], &answer);
        // Clearing the request both publishes the answer and prevents duplicate service
        request = -1;
        check(pthread_cond_signal(&changed));
    }
    check(pthread_mutex_unlock(&gate));
    return NULL;
}

int main(void) {
    pthread_t server;
    check(pthread_create(&server, NULL, serve, NULL));
    check(pthread_mutex_lock(&gate));
    for (int i = 3; i >= 0; --i) {
        request = i;
        check(pthread_cond_signal(&changed));
        while (request >= 0) check(pthread_cond_wait(&changed, &gate));
        actual[i] = answer;
    }
    check(pthread_mutex_unlock(&gate));
    check(pthread_join(server, NULL));
    check(pthread_cond_destroy(&changed));
    check(pthread_mutex_destroy(&gate));
    verify();
}

// Rust code
/*
/// Locate the first repeated packet ID using a one-based position or zero if absent
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn retransmission(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let duplicate = (1..8)
        .find(|&i| x[..i].contains(&x[i]))
        .map_or(0, |i| i as i32 + 1);
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(duplicate) };
}
*/
