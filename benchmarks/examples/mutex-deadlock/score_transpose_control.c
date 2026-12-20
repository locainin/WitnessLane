// Shift a melody by a whole tone and route notes to voice ranges
// Release bass and soprano before requesting the peer to break bass -> tenor -> alto -> bass and soprano -> descant -> soprano
// Finish reading the previous assignments before reserving the new ones

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t target_voice(uint32_t note);

static pthread_mutex_t bass = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t tenor = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t alto = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t soprano = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t descant = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static const uint32_t inputs[] = {47, 59, 42, 83, 71};

static void request_peer(uint32_t peer) {
    switch (peer) {
        case 0:
            require_success(pthread_mutex_lock(&bass));
            require_success(pthread_mutex_unlock(&bass));
            break;
        case 1:
            require_success(pthread_mutex_lock(&tenor));
            require_success(pthread_mutex_unlock(&tenor));
            break;
        case 2:
            require_success(pthread_mutex_lock(&alto));
            require_success(pthread_mutex_unlock(&alto));
            break;
        case 3:
            require_success(pthread_mutex_lock(&soprano));
            require_success(pthread_mutex_unlock(&soprano));
            break;
        case 4:
            require_success(pthread_mutex_lock(&descant));
            require_success(pthread_mutex_unlock(&descant));
            break;
        default: abort();
    }
}

static void *process_bass(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&tenor));
    const uint32_t note = inputs[0];
    require_success(pthread_mutex_unlock(&tenor));
    rendezvous();
    const uint32_t peer = target_voice(note);
    require_success(pthread_mutex_lock(&bass));
    rendezvous();
    require_success(pthread_mutex_unlock(&bass));
    if (peer != 1) abort();
    request_peer(peer);
    return NULL;
}

static void *process_tenor(void *unused) {
    (void)unused;
    const uint32_t note = inputs[1];
    rendezvous();
    const uint32_t peer = target_voice(note);
    require_success(pthread_mutex_lock(&tenor));
    rendezvous();
    if (peer != 2) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&tenor));
    return NULL;
}

static void *process_alto(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&bass));
    const uint32_t note = inputs[2];
    require_success(pthread_mutex_unlock(&bass));
    rendezvous();
    const uint32_t peer = target_voice(note);
    require_success(pthread_mutex_lock(&alto));
    rendezvous();
    if (peer != 0) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&alto));
    return NULL;
}

static void *process_soprano(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&descant));
    const uint32_t note = inputs[3];
    require_success(pthread_mutex_unlock(&descant));
    rendezvous();
    const uint32_t peer = target_voice(note);
    require_success(pthread_mutex_lock(&soprano));
    rendezvous();
    require_success(pthread_mutex_unlock(&soprano));
    if (peer != 4) abort();
    request_peer(peer);
    return NULL;
}

static void *process_descant(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&soprano));
    const uint32_t note = inputs[4];
    require_success(pthread_mutex_unlock(&soprano));
    rendezvous();
    const uint32_t peer = target_voice(note);
    require_success(pthread_mutex_lock(&descant));
    rendezvous();
    if (peer != 3) abort();
    request_peer(peer);
    require_success(pthread_mutex_unlock(&descant));
    return NULL;
}

int main(void) {
    pthread_t jobs[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    require_success(pthread_create(&jobs[0], NULL, process_bass, NULL));
    require_success(pthread_create(&jobs[1], NULL, process_tenor, NULL));
    require_success(pthread_create(&jobs[2], NULL, process_alto, NULL));
    require_success(pthread_create(&jobs[3], NULL, process_soprano, NULL));
    require_success(pthread_create(&jobs[4], NULL, process_descant, NULL));
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&bass));
    require_success(pthread_mutex_destroy(&tenor));
    require_success(pthread_mutex_destroy(&alto));
    require_success(pthread_mutex_destroy(&soprano));
    require_success(pthread_mutex_destroy(&descant));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn target_voice(note: u32) -> u32 {
    let pitch = note % 128 + 2;
    pitch.saturating_sub(36) / 12
}
*/
