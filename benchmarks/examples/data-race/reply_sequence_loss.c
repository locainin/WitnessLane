// The server acknowledges the last request before storing its reply

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void sequence_loss(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {1, 2, 5, 6, 8, 9, 11, 13},
    {13, 14, 15, 16, 17, 18, 19, 20},
    {0, 4, 8, 12, 16, 20, 24, 28},
    {1, 3, 4, 5, 6, 7, 8, 9},
};

static void check(int status) {
    if (status) abort();
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int request = -1;
static int32_t answer;

static void *serve(void *unused) {
    (void)unused;
    check(pthread_mutex_lock(&gate));
    for (;;) {
        while (request < 0) check(pthread_cond_wait(&changed, &gate));
        int index = request;
        request = -1;
        check(pthread_cond_signal(&changed));
        // The shutdown path drops the lock before calculating the final answer
        if (index == 0) check(pthread_mutex_unlock(&gate));
        sequence_loss(blocks[index], &answer);
        if (index == 0) return NULL;
    }
}

int main(void) {
    pthread_t server;
    check(pthread_create(&server, NULL, serve, NULL));
    check(pthread_mutex_lock(&gate));
    for (int i = 3; i >= 0; --i) {
        request = i;
        check(pthread_cond_signal(&changed));
        while (request >= 0) check(pthread_cond_wait(&changed, &gate));
        // INTENTIONAL UB: a cleared request no longer guarantees a completed reply
        volatile int32_t loss = answer;
        (void)loss;
    }
    check(pthread_mutex_unlock(&gate));
    check(pthread_join(server, NULL));
    check(pthread_cond_destroy(&changed));
    check(pthread_mutex_destroy(&gate));
}

// Rust code
/*
/// Measure missing sequence numbers between strictly increasing packet IDs
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sequence_loss(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let missing = x.windows(2).map(|pair| pair[1] - pair[0] - 1).sum();
    // The caller must synchronize access to the output slot
    unsafe { out.write(missing) };
}
*/
