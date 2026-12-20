#ifndef WITNESS_GENERIC_LOCKS_H
#define WITNESS_GENERIC_LOCKS_H

#include <pthread.h>
#include <stddef.h>
#include <stdint.h>

// The caller connects descriptor 4 to the bounded lock observation stream
void __wl_rust_mutex_site(const char *site);
uint64_t __wl_rust_mutex_request(const void *word, int blocking);
void __wl_rust_mutex_result(uint64_t id, const void *word, int acquired);
void __wl_rust_mutex_release(const void *word);
void __wl_rust_mutex_released(const void *word);
void __wl_rust_barrier_arrive(const char *site, const void *address, uint64_t count);
void __wl_rust_barrier_leave(const char *site, const void *address, int status);

int witness_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site);
int witness_mutex_destroy(pthread_mutex_t *mutex, const char *site);
int witness_mutex_lock(pthread_mutex_t *mutex, const char *site);
int witness_mutex_trylock(pthread_mutex_t *mutex, const char *site);
int witness_mutex_unlock(pthread_mutex_t *mutex, const char *site);
int witness_mutex_lock_default(pthread_mutex_t *mutex, const char *site);
int witness_mutex_trylock_default(pthread_mutex_t *mutex, const char *site);
int witness_mutex_unlock_default(pthread_mutex_t *mutex, const char *site);
int witness_thread_create(pthread_t *thread, const pthread_attr_t *attr,
                          void *(*start)(void *), void *argument, const char *site);
int witness_thread_join(pthread_t thread, void **value, const char *site);
int witness_thread_detach(pthread_t thread, const char *site);

#ifdef PTHREAD_BARRIER_SERIAL_THREAD
int witness_barrier_init(pthread_barrier_t *barrier, const pthread_barrierattr_t *attr,
                         unsigned count, const char *site);
int witness_barrier_wait(pthread_barrier_t *barrier, const char *site);
int witness_barrier_destroy(pthread_barrier_t *barrier, const char *site);
#endif

#endif
