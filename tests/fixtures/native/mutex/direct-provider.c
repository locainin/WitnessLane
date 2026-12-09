#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t guard;

static void *worker(void *argument) {
    return argument;
}

int main(void) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, worker, NULL)) return 10;
    if (pthread_join(thread, NULL)) return 11;
    pthread_mutexattr_t attributes;
    if (pthread_mutexattr_init(&attributes)) return 1;
    if (pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_ERRORCHECK)) return 2;
    if (pthread_mutex_init(&guard, &attributes)) return 3;
    if (pthread_mutexattr_destroy(&attributes)) return 4;
    if (pthread_mutex_lock(&guard)) return 5;
    if (pthread_mutex_unlock(&guard)) return 6;
    int control = getenv("WL_MUTEX_CONTROL") != NULL;
    if (control && pthread_mutex_lock(&guard)) return 7;
    int result = pthread_mutex_unlock(&guard);
    if (result != (control ? 0 : EPERM)) return 8;
    if (pthread_mutex_destroy(&guard)) return 9;
    return 0;
}
