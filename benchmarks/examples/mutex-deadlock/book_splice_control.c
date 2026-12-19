// Resolve page references across chapters of unequal length before splicing
// Release tables before requesting the peer to break tables -> appendix -> tables
// Finish reading the previous assignments before reserving the new ones

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t chapter(uint32_t page);

static pthread_mutex_t intro = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t maps = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t tables = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t appendix = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t binding = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {8, 20, 38, 23};

static void request_peer(uint32_t peer) {
    switch (peer) {
        case 1:
            require_success(pthread_mutex_lock(&maps));
            require_success(pthread_mutex_unlock(&maps));
            break;
        case 2:
            require_success(pthread_mutex_lock(&tables));
            require_success(pthread_mutex_unlock(&tables));
            break;
        case 3:
            require_success(pthread_mutex_lock(&appendix));
            require_success(pthread_mutex_unlock(&appendix));
            break;
        default: abort();
    }
}

static void *process_intro(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&maps));
    const uint32_t page = inputs[0];
    require_success(pthread_mutex_unlock(&maps));
    rendezvous();
    const uint32_t peer = chapter(page);
    require_success(pthread_mutex_lock(&intro));
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&intro));
    return NULL;
}

static void *process_maps(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&tables));
    const uint32_t page = inputs[1];
    require_success(pthread_mutex_unlock(&tables));
    rendezvous();
    const uint32_t peer = chapter(page);
    require_success(pthread_mutex_lock(&binding));
    require_success(pthread_mutex_lock(&maps));
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&maps));
    require_success(pthread_mutex_unlock(&binding));
    return NULL;
}

static void *process_tables(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&appendix));
    const uint32_t page = inputs[2];
    require_success(pthread_mutex_unlock(&appendix));
    rendezvous();
    const uint32_t peer = chapter(page);
    require_success(pthread_mutex_lock(&tables));
    rendezvous();
    require_success(pthread_mutex_unlock(&tables));
    if (peer != 3) abort();
    request_peer(peer);
    return NULL;
}

static void *process_appendix(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&intro));
    const uint32_t page = inputs[3];
    require_success(pthread_mutex_unlock(&intro));
    rendezvous();
    const uint32_t peer = chapter(page);
    require_success(pthread_mutex_lock(&appendix));
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&appendix));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_intro, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_maps, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_tables, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_appendix, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&intro));
    require_success(pthread_mutex_destroy(&maps));
    require_success(pthread_mutex_destroy(&tables));
    require_success(pthread_mutex_destroy(&appendix));
    require_success(pthread_mutex_destroy(&binding));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn chapter(page: u32) -> u32 {
    let mut offset = page;
    for (chapter, pages) in [6, 12, 15, 7].into_iter().enumerate() {
        if offset < pages {
            return chapter as u32;
        }
        offset -= pages;
    }
    unreachable!()
}
*/
