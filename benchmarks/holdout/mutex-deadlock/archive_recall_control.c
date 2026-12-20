// Send each catalog request to the archive handling its three letter format
// Dependency path through text -> audio -> photo -> text
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t archive(uint32_t extension);

static pthread_mutex_t text = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t audio = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t photo = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t video = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t index = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;
static _Atomic uint32_t board[5];

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void reserve(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_lock(&text)); break;
        case 1: require_success(pthread_mutex_lock(&audio)); break;
        case 2: require_success(pthread_mutex_lock(&photo)); break;
        case 3: require_success(pthread_mutex_lock(&video)); break;
        case 4: require_success(pthread_mutex_lock(&index)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&text)); break;
        case 1: require_success(pthread_mutex_unlock(&audio)); break;
        case 2: require_success(pthread_mutex_unlock(&photo)); break;
        case 3: require_success(pthread_mutex_unlock(&video)); break;
        case 4: require_success(pthread_mutex_unlock(&index)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 2, 0, 0, 3};
static const uint32_t publisher[] = {2, 3, 4, 0, 1};
static const uint32_t inputs[] = {0x747874, 0x6d7034, 0x776176, 0x706e67, 0x637376};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Publish one route per slot before consuming another worker’s route
    reserve(slot);
    atomic_store(&board[slot], archive(inputs[slot]));
    rendezvous();
    const uint32_t owner = publisher[slot];
    const uint32_t peer = atomic_load(&board[owner]);
    if (peer != expected[slot]) abort();

    if (slot > peer) {
        release(slot);
        reserve(peer);
        reserve(slot);
        release(slot);
        release(peer);
    } else {
        reserve(peer);
        release(peer);
        release(slot);
    }
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    uint32_t slots[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    for (uint32_t i = 0; i < 5; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&text));
    require_success(pthread_mutex_destroy(&audio));
    require_success(pthread_mutex_destroy(&photo));
    require_success(pthread_mutex_destroy(&video));
    require_success(pthread_mutex_destroy(&index));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn archive(extension: u32) -> u32 {
    let bytes = extension.to_be_bytes();
    match &bytes[1..] {
        b"txt" | b"csv" => 0,
        b"wav" => 1,
        b"png" => 2,
        b"mp4" => 3,
        _ => 4,
    }
}
*/
