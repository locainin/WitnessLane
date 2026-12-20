// Compare the four leg scores and book a review with the best scoring team
// Dependency path through amber -> cyan -> green -> amber
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t winner(uint32_t scores);

static pthread_mutex_t amber = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t blue = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t cyan = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t green = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t judges = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void reserve(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_lock(&amber)); break;
        case 1: require_success(pthread_mutex_lock(&blue)); break;
        case 2: require_success(pthread_mutex_lock(&cyan)); break;
        case 3: require_success(pthread_mutex_lock(&green)); break;
        case 4: require_success(pthread_mutex_lock(&judges)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&amber)); break;
        case 1: require_success(pthread_mutex_unlock(&blue)); break;
        case 2: require_success(pthread_mutex_unlock(&cyan)); break;
        case 3: require_success(pthread_mutex_unlock(&green)); break;
        case 4: require_success(pthread_mutex_unlock(&judges)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {2, 2, 3, 0, 1};
static const uint32_t inputs[] = {0x1911, 0x2a51, 0xf251, 0x1039, 0x11b3};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Inspect the pair in global order before starting the update
    const uint32_t peer = winner(inputs[slot]);
    const uint32_t low = slot < peer ? slot : peer;
    const uint32_t high = slot < peer ? peer : slot;
    reserve(low);
    reserve(high);
    if (peer != expected[slot]) abort();
    release(high);
    release(low);
    rendezvous();
    reserve(slot);
    rendezvous();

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
    require_success(pthread_mutex_destroy(&amber));
    require_success(pthread_mutex_destroy(&blue));
    require_success(pthread_mutex_destroy(&cyan));
    require_success(pthread_mutex_destroy(&green));
    require_success(pthread_mutex_destroy(&judges));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn winner(scores: u32) -> u32 {
    let score = |team: u32| (scores >> (4 * team)) & 15;
    (1..4).fold(0, |best, team| {
        if score(team) > score(best) {
            team
        } else {
            best
        }
    })
}
*/
