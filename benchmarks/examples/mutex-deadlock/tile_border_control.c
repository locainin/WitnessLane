// Clamp a missing west neighbor to the first tile when extending a map border
// Release hill before requesting the peer to break coast -> hill -> coast

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t west_tile(uint32_t column);

static pthread_mutex_t coast = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t hill = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t valley = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lake = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t palette = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t legend = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void request_peer(uint32_t peer) {
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&coast));
            require_success(pthread_mutex_unlock(&coast));
            break;
        case 1:
            require_success(pthread_mutex_lock(&hill));
            require_success(pthread_mutex_unlock(&hill));
            break;
        case 2:
            require_success(pthread_mutex_lock(&valley));
            require_success(pthread_mutex_unlock(&valley));
            break;
        default: abort();
    }
}

static void *process_coast(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&coast));
    require_success(pthread_mutex_lock(&palette));
    const uint32_t peer = west_tile(2);
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&palette));
    require_success(pthread_mutex_unlock(&coast));
    return NULL;
}

static void *process_hill(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&hill));
    const uint32_t peer = west_tile(0);
    rendezvous();
    require_success(pthread_mutex_unlock(&hill));
    if (peer != 0) abort();
    request_peer(peer);
    return NULL;
}

static void *process_valley(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&valley));
    const uint32_t peer = west_tile(2);
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&valley));
    return NULL;
}

static void *process_lake(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lake));
    require_success(pthread_mutex_lock(&legend));
    const uint32_t peer = west_tile(3);
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&legend));
    require_success(pthread_mutex_unlock(&lake));
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    require_success(pthread_create(&jobs[0], NULL, process_coast, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_hill, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_valley, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_lake, NULL));
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&coast));
    require_success(pthread_mutex_destroy(&hill));
    require_success(pthread_mutex_destroy(&valley));
    require_success(pthread_mutex_destroy(&lake));
    require_success(pthread_mutex_destroy(&palette));
    require_success(pthread_mutex_destroy(&legend));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn west_tile(column: u32) -> u32 {
    column.saturating_sub(1)
}
*/
