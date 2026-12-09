#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdatomic.h>
#include <stddef.h>

static pthread_mutex_t dawn = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t dusk = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t rendezvous;
static atomic_int first_done;
static int control;

extern void inspect_order(int);

void visit_pair(int reverse) {
    if (control == 3) pthread_mutex_lock(&gate);
    if (reverse) {
        pthread_mutex_lock(&dusk);
        pthread_mutex_lock(&dawn);
        pthread_mutex_unlock(&dawn);
        pthread_mutex_unlock(&dusk);
    } else {
        pthread_mutex_lock(&dawn);
        pthread_mutex_lock(&dusk);
        pthread_mutex_unlock(&dusk);
        pthread_mutex_unlock(&dawn);
    }
    if (control == 3) pthread_mutex_unlock(&gate);
}

static void *morning(void *unused) {
    (void)unused;
    if (control != 2) pthread_barrier_wait(&rendezvous);
    inspect_order(0);
    if (control == 1) inspect_order(1);
    atomic_store(&first_done, 1);
    if (control != 2) pthread_barrier_wait(&rendezvous);
    return NULL;
}

static void *evening(void *unused) {
    (void)unused;
    if (control != 2) pthread_barrier_wait(&rendezvous);
    while (!atomic_load(&first_done)) {}
    if (control != 1) inspect_order(control == 4 ? 0 : 1);
    if (control != 2) pthread_barrier_wait(&rendezvous);
    return NULL;
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    control = argv[1][0] - '0';
    pthread_t first, second;
    if (pthread_barrier_init(&rendezvous, NULL, 2) != 0) return 2;
    if (pthread_create(&first, NULL, morning, NULL) != 0) return 2;
    if (control == 2 && pthread_join(first, NULL) != 0) return 2;
    if (pthread_create(&second, NULL, evening, NULL) != 0) return 2;
    if (control != 2 && pthread_join(first, NULL) != 0) return 2;
    if (pthread_join(second, NULL) != 0) return 2;
    return pthread_barrier_destroy(&rendezvous) == 0 ? 0 : 2;
}

/* RUST
unsafe extern "C" {
    fn visit_pair(reverse: i32);
}

#[unsafe(no_mangle)]
pub extern "C" fn inspect_order(reverse: i32) {
    // C owns the two process-wide mutexes and chooses the acquisition order
    unsafe { visit_pair(reverse) };
}
END RUST */
