// Assign pickups to the nearest depot using grid distance
// Release market before requesting the peer to break square -> park -> market -> square
// Finish reading the previous assignments before reserving the new ones

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t nearest_depot(uint32_t point);

static pthread_mutex_t square = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t park = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t market = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t dock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t station = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t cashbox = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {0x0601, 0x0306, 0x0100, 0x0405, 0x0500};

static void request_peer(uint32_t peer) {
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&square));
            require_success(pthread_mutex_unlock(&square));
            break;
        case 1:
            require_success(pthread_mutex_lock(&park));
            require_success(pthread_mutex_unlock(&park));
            break;
        case 2:
            require_success(pthread_mutex_lock(&market));
            require_success(pthread_mutex_unlock(&market));
            break;
        default: abort();
    }
}

static void *process_square(void *unused) {
    (void)unused;
    const uint32_t point = inputs[0];
    rendezvous();
    const uint32_t peer = nearest_depot(point);
    require_success(pthread_mutex_lock(&square));
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&square));
    return NULL;
}

static void *process_park(void *unused) {
    (void)unused;
    const uint32_t point = inputs[1];
    rendezvous();
    const uint32_t peer = nearest_depot(point);
    require_success(pthread_mutex_lock(&park));
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&park));
    return NULL;
}

static void *process_market(void *unused) {
    (void)unused;
    const uint32_t point = inputs[2];
    rendezvous();
    const uint32_t peer = nearest_depot(point);
    require_success(pthread_mutex_lock(&market));
    require_success(pthread_mutex_lock(&cashbox));
    rendezvous();
    require_success(pthread_mutex_unlock(&market));
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&cashbox));
    return NULL;
}

static void *process_dock(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&market));
    const uint32_t point = inputs[3];
    require_success(pthread_mutex_unlock(&market));
    rendezvous();
    const uint32_t peer = nearest_depot(point);
    require_success(pthread_mutex_lock(&dock));
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&dock));
    return NULL;
}

static void *process_station(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&park));
    const uint32_t point = inputs[4];
    require_success(pthread_mutex_unlock(&park));
    rendezvous();
    const uint32_t peer = nearest_depot(point);
    require_success(pthread_mutex_lock(&station));
    rendezvous();
    if (peer != 1) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&station));
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    require_success(pthread_create(&jobs[0], NULL, process_square, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_park, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_market, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_dock, NULL));
    require_success(pthread_create(&jobs[4], NULL, process_station, NULL));
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&square));
    require_success(pthread_mutex_destroy(&park));
    require_success(pthread_mutex_destroy(&market));
    require_success(pthread_mutex_destroy(&dock));
    require_success(pthread_mutex_destroy(&station));
    require_success(pthread_mutex_destroy(&cashbox));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn nearest_depot(point: u32) -> u32 {
    let depots = [(0, 0), (6, 0), (3, 5), (8, 8), (0, 9)];
    let (x, y) = ((point >> 8) & 255, point & 255);
    let (depot, _) = depots
        .iter()
        .enumerate()
        .min_by_key(|(_, (a, b))| x.abs_diff(*a) + y.abs_diff(*b))
        .unwrap();
    depot as u32
}
*/
