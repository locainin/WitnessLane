// Concurrent writes to a struct double field across C and Rust FFI
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdlib.h>

typedef struct { int id; double score; } Record;

extern void rust_update_score(double *score);

static pthread_barrier_t bar;

static void *worker(void *arg) {
    Record *r = (Record *)arg;
    pthread_barrier_wait(&bar);
    rust_update_score(&r->score);
    return NULL;
}

int main(void) {
    Record *r = (Record *)malloc(sizeof(Record));
    if (!r) return EXIT_FAILURE;
    r->id = 1;
    r->score = 0.0;
    pthread_barrier_init(&bar, NULL, 2);
    pthread_t t;
    pthread_create(&t, NULL, worker, r);
    pthread_barrier_wait(&bar);
    volatile double *slot = &r->score;
    for (int i = 0; i < 64; ++i) *slot = (double)i * 2.5;
    pthread_join(t, NULL);
    pthread_barrier_destroy(&bar);
    free(r);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_update_score(score: *mut f64) {
    if score.is_null() {
        return;
    }
    for i in 0..64_u32 {
        unsafe { score.write_volatile(f64::from(i) * 1.5) };
    }
}
*/
