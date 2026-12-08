// C -> Rust -> C reenters the same explicitly nonrecursive mutex.
#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_notify(void (*callback)(void));
static pthread_mutex_t station;
static void checked(int status) { if (status != 0) abort(); }
static void observe(void) {
    fputs("Rust called back into C before C released station\n", stderr);
    checked(pthread_mutex_lock(&station));
    checked(pthread_mutex_unlock(&station));
}
int main(void) {
    pthread_mutexattr_t attributes;
    checked(pthread_mutexattr_init(&attributes));
    checked(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_NORMAL));
    checked(pthread_mutex_init(&station, &attributes));
    checked(pthread_mutexattr_destroy(&attributes));
    checked(pthread_mutex_lock(&station));
    mx_notify(observe);
    checked(pthread_mutex_unlock(&station));
    checked(pthread_mutex_destroy(&station));
}

/* RUST
/// Immediately invokes C's callback on the caller's existing thread.
// ABI: This unique exported symbol matches C's function-pointer type.
#[unsafe(no_mangle)]
pub extern "C" fn mx_notify(callback: extern "C" fn()) {
    callback();
}
END RUST */
