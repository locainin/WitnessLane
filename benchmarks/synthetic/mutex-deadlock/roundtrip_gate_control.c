// A common outer lock serializes both orders through the callback

#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t left = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t right = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
extern void route(int phase);

static void require_success(int status) {
    if (status != 0) abort();
}

void nested(int phase) {
    switch (phase) {
    case 0:
        require_success(pthread_mutex_lock(&right));
        require_success(pthread_mutex_unlock(&right));
        return;
    case 1:
        require_success(pthread_mutex_lock(&left));
        require_success(pthread_mutex_unlock(&left));
        return;
    default:
        abort();
    }
}

static void outer(int phase) {
    switch (phase) {
    case 0:
        require_success(pthread_mutex_lock(&left));
        route(0);
        require_success(pthread_mutex_unlock(&left));
        return;
    case 1:
        require_success(pthread_mutex_lock(&right));
        route(1);
        require_success(pthread_mutex_unlock(&right));
        return;
    default:
        abort();
    }
}

static void *worker(void *arg) {
    int phase = *(const int *)arg;
    require_success(pthread_mutex_lock(&gate));
    outer(phase);
    require_success(pthread_mutex_unlock(&gate));
    return NULL;
}

int main(void) {
    pthread_t threads[2];
    int phases[] = {0, 1};
    require_success(pthread_create(&threads[0], NULL, worker, &phases[0]));
    require_success(pthread_create(&threads[1], NULL, worker, &phases[1]));
    require_success(pthread_join(threads[0], NULL));
    require_success(pthread_join(threads[1], NULL));
    require_success(pthread_mutex_destroy(&left));
    require_success(pthread_mutex_destroy(&right));
    require_success(pthread_mutex_destroy(&gate));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn nested(phase: i32);
}

/// # Safety
/// The worker holds the phase's outer mutex and all locks remain live
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(phase: i32) {
    // SAFETY: finish the nested request before the caller releases its guard
    unsafe { nested(phase) };
}
*/
