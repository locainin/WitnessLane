#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static pthread_mutex_t first;
static pthread_mutex_t second;
static pthread_mutex_t third;
static pthread_mutex_t fourth;
static pthread_mutex_t rejected;
static pthread_barrier_t ready;
enum run_mode { CYCLE, PASS, BLOCKED, BLOCKED_0, BLOCKED_1, DISJOINT, DISJOINT_PARTIAL, COMBINED, COMBINED_REJECTED, COMBINED_CYCLE };
static enum run_mode mode;

extern void rust_bridge(int index);

static void checked(int result) {
    if (result != 0) abort();
}

static void own(int index) {
    // Each slot stays private to the instrumented mutex operations
    if (index == 0) checked(pthread_mutex_lock(&first));
    else if (index == 1) checked(pthread_mutex_lock(&second));
    else if (index == 2) checked(pthread_mutex_lock(&third));
    else checked(pthread_mutex_lock(&fourth));
}

static void release(int index) {
    if (index == 0) checked(pthread_mutex_unlock(&first));
    else if (index == 1) checked(pthread_mutex_unlock(&second));
    else if (index == 2) checked(pthread_mutex_unlock(&third));
    else checked(pthread_mutex_unlock(&fourth));
}

static void errorcheck(void) {
    pthread_mutexattr_t attributes;
    checked(pthread_mutexattr_init(&attributes));
    checked(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_ERRORCHECK));
    checked(pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_PRIVATE));
    checked(pthread_mutex_init(&rejected, &attributes));
    checked(pthread_mutexattr_destroy(&attributes));
    checked(pthread_mutex_lock(&rejected));
    if (mode != COMBINED_CYCLE) {
        int result = pthread_mutex_lock(&rejected);
        if (result != EDEADLK) abort();
        if (dprintf(STDOUT_FILENO, "rejected %ld %d\n", (long)gettid(), result) < 0) abort();
    }
    checked(pthread_mutex_unlock(&rejected));
    checked(pthread_mutex_destroy(&rejected));
}

void c_request(int index) {
    if (index == -1) { errorcheck(); return; }
    // The final holder leaves an open chain in the blocked control
    if ((mode == BLOCKED && index == 2) || (mode == BLOCKED_0 && index == 0) ||
        (mode == BLOCKED_1 && index == 1)) for (;;) pause();
    if (mode == DISJOINT_PARTIAL && index >= 2) return;
    if (dprintf(STDOUT_FILENO, "request %d\n", index) < 0) abort();
    int next = mode == DISJOINT || mode == DISJOINT_PARTIAL ? index ^ 1 : (index + 1) % 3;
    own(next);
    release(next);
}

static void *work(void *argument) {
    int index = *(int *)argument;
    own(index);
    if (dprintf(STDOUT_FILENO, "ready %d %ld\n", index, (long)gettid()) < 0) abort();
    int released = mode == PASS || mode == COMBINED_REJECTED || (mode == DISJOINT_PARTIAL && index >= 2);
    if (released) release(index);
    int result = pthread_barrier_wait(&ready);
    if (result != 0 && result != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    rust_bridge(index);
    if (!released) release(index);
    return NULL;
}

int main(void) {
    const char *setting = getenv("WL_MODE");
    mode = setting && strcmp(setting, "pass") == 0 ? PASS :
           setting && strcmp(setting, "blocked") == 0 ? BLOCKED :
           setting && strcmp(setting, "blocked-0") == 0 ? BLOCKED_0 :
           setting && strcmp(setting, "blocked-1") == 0 ? BLOCKED_1 :
           setting && strcmp(setting, "disjoint") == 0 ? DISJOINT :
           setting && strcmp(setting, "disjoint-partial") == 0 ? DISJOINT_PARTIAL :
           setting && strcmp(setting, "combined") == 0 ? COMBINED :
           setting && strcmp(setting, "combined-rejected") == 0 ? COMBINED_REJECTED :
           setting && strcmp(setting, "combined-cycle") == 0 ? COMBINED_CYCLE : CYCLE;

    // Normal private mutexes have defined blocking behavior
    pthread_mutexattr_t attributes;
    checked(pthread_mutexattr_init(&attributes));
    checked(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_NORMAL));
    checked(pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_PRIVATE));
    checked(pthread_mutex_init(&first, &attributes));
    checked(pthread_mutex_init(&second, &attributes));
    checked(pthread_mutex_init(&third, &attributes));
    checked(pthread_mutex_init(&fourth, &attributes));
    checked(pthread_mutexattr_destroy(&attributes));
    int count = mode == DISJOINT || mode == DISJOINT_PARTIAL ? 4 : 3;
    checked(pthread_barrier_init(&ready, NULL, (unsigned)count));
    if (mode == COMBINED || mode == COMBINED_REJECTED || mode == COMBINED_CYCLE) rust_bridge(-1);

    int indices[] = {0, 1, 2, 3};
    pthread_t workers[4];
    for (int index = 0; index < count; index++) checked(pthread_create(&workers[index], NULL, work, &indices[index]));
    for (int index = 0; index < count; index++) checked(pthread_join(workers[index], NULL));
    checked(pthread_barrier_destroy(&ready));
    checked(pthread_mutex_destroy(&first));
    checked(pthread_mutex_destroy(&second));
    checked(pthread_mutex_destroy(&third));
    checked(pthread_mutex_destroy(&fourth));
    puts("complete");
    return 0;
}

/* RUST
unsafe extern "C" {
    fn c_request(index: i32);
}

#[unsafe(no_mangle)]
pub extern "C" fn rust_bridge(index: i32) {
    println!("cross {index}");
    // SAFETY: C passes a live slot index or the error-checking setup marker
    unsafe { c_request(index) };
}
END RUST */
