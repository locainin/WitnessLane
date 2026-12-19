// Two independent exchanges transfer stock between bins 0 and 1 and between bins 2 and 3
// South and west release their source bins before requesting the destination

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

extern void transfer_to_peer(int source);

static pthread_mutex_t north = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t south = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t east = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t west = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t reserved;

static void require_success(int status) {
    if (status != 0) abort();
}

static void reserve(int bin) {
    switch (bin) {
        case 0: require_success(pthread_mutex_lock(&north)); break;
        case 1: require_success(pthread_mutex_lock(&south)); break;
        case 2: require_success(pthread_mutex_lock(&east)); break;
        case 3: require_success(pthread_mutex_lock(&west)); break;
        default: abort();
    }
}

static void release(int bin) {
    switch (bin) {
        case 0: require_success(pthread_mutex_unlock(&north)); break;
        case 1: require_success(pthread_mutex_unlock(&south)); break;
        case 2: require_success(pthread_mutex_unlock(&east)); break;
        case 3: require_success(pthread_mutex_unlock(&west)); break;
        default: abort();
    }
}

void receive_stock(int destination) {
    reserve(destination);
    release(destination);
}

static void *transfer(void *argument) {
    const int source = *(const int *)argument;
    reserve(source);
    // No peer can start its second request until every bin is held
    int status = pthread_barrier_wait(&reserved);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    if (source == 1 || source == 3) release(source);
    transfer_to_peer(source);
    if (source == 0 || source == 2) release(source);
    return NULL;
}

int main(void) {
    int bins[4] = {0, 1, 2, 3};
    pthread_t orders[4];
    require_success(pthread_barrier_init(&reserved, NULL, 4));
    for (int i = 0; i < 4; ++i) {
        require_success(pthread_create(&orders[i], NULL, transfer, &bins[i]));
    }
    for (int i = 0; i < 4; ++i) require_success(pthread_join(orders[i], NULL));
    require_success(pthread_barrier_destroy(&reserved));
    require_success(pthread_mutex_destroy(&north));
    require_success(pthread_mutex_destroy(&south));
    require_success(pthread_mutex_destroy(&east));
    require_success(pthread_mutex_destroy(&west));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn receive_stock(destination: i32);
}

/// # Safety
/// The four C bins must remain initialized until every order finishes
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transfer_to_peer(source: i32) {
    // SAFETY: flipping the low bit selects the other bin in the same exchange
    unsafe { receive_stock(source ^ 1) };
}
*/
