#include <errno.h>
#include <pthread.h>
#include <semaphore.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static uint64_t shared;
static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;
static sem_t turn;
static int rust_first;
extern void rust_write(uint64_t *value);

static void wait_turn(void) {
    // Retry only an interrupted wait; all other failures stop the control
    while (sem_wait(&turn) != 0) {
        if (errno != EINTR) abort();
    }
}

static void *c_writer(void *unused) {
    (void)unused;
    if (rust_first) wait_turn();
    if (pthread_mutex_lock(&guard) != 0) abort();
    shared = UINT64_C(101);
    if (pthread_mutex_unlock(&guard) != 0) abort();
    if (!rust_first && sem_post(&turn) != 0) abort();
    return NULL;
}

static void *rust_writer(void *unused) {
    (void)unused;
    if (!rust_first) wait_turn();
    if (pthread_mutex_lock(&guard) != 0) abort();
    rust_write(&shared);
    if (pthread_mutex_unlock(&guard) != 0) abort();
    if (rust_first && sem_post(&turn) != 0) abort();
    return NULL;
}

int main(void) {
    const char *setting = getenv("WL_FIRST_WRITER");
    if (!setting || (strcmp(setting, "c") != 0 && strcmp(setting, "rust") != 0)) return 5;
    rust_first = strcmp(setting, "rust") == 0;
    if (sem_init(&turn, 0, 0) != 0) return 6;
    pthread_t c_thread;
    pthread_t rust_thread;
    if (pthread_create(&c_thread, NULL, c_writer, NULL) != 0) return 1;
    if (pthread_create(&rust_thread, NULL, rust_writer, NULL) != 0) return 2;
    if (pthread_join(c_thread, NULL) != 0) return 3;
    if (pthread_join(rust_thread, NULL) != 0) return 4;
    if (sem_destroy(&turn) != 0) return 7;
    uint64_t final = shared;
    return final != UINT64_C(101) && final != UINT64_C(202);
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_write(value: *mut u64) {
    // SAFETY: C passes a live aligned value while holding its mutex
    unsafe { *value = 202; }
}
*/
