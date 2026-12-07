#ifndef WITNESS_LOCKS_INTERNAL_H
#define WITNESS_LOCKS_INTERNAL_H

#include <stddef.h>
#include <stdint.h>

// These helpers share one registry and one native event sequence
#define WITNESS_LOCKS_INTERNAL __attribute__((visibility("hidden")))
WITNESS_LOCKS_INTERNAL void witness_locks_fail(void);
WITNESS_LOCKS_INTERNAL int witness_locks_registry_lock(void);
WITNESS_LOCKS_INTERNAL void witness_locks_registry_unlock(void);
WITNESS_LOCKS_INTERNAL int witness_locks_valid_site(const char *site);
WITNESS_LOCKS_INTERNAL uint64_t witness_locks_next_sequence(void);
WITNESS_LOCKS_INTERNAL void witness_locks_write_record(const char *line, int length, size_t capacity);
WITNESS_LOCKS_INTERNAL int witness_locks_qualified_thread_provider(int joining);
WITNESS_LOCKS_INTERNAL int witness_locks_qualified_barrier_profile(void);

// Exported runtime and compiler-inserted hook prototypes
uint64_t witness_thread_token(void);
void witness_thread_observe(const char *site, uint64_t token, uint64_t parent, int started);
void witness_join_observe(const char *site, uint64_t token, int started);
int __witnesslane_compiled_thread_create(pthread_t *thread, const pthread_attr_t *attr,
                                         void *(*start)(void *), void *argument, const char *site);
int __witnesslane_compiled_thread_create_heap(pthread_t *thread, const pthread_attr_t *attr,
                                              void *(*start)(void *), void *argument, const char *site,
                                              uint64_t heap_sequence);
int __witnesslane_compiled_thread_join(pthread_t thread, void **value, const char *site);
int __witnesslane_compiled_pthread_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site);
int __witnesslane_compiled_pthread_mutex_init_rust_custody(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site);
int __witnesslane_compiled_pthread_mutex_init_closed(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site);
int __witnesslane_compiled_pthread_mutex_lock(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_lock_closed(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_lock_closed_dynamic(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_trylock(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_trylock_closed(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_trylock_closed_dynamic(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_unlock(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_unlock_closed(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_unlock_closed_dynamic(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_destroy(pthread_mutex_t *mutex, const char *site);
int __witnesslane_compiled_pthread_mutex_destroy_closed(pthread_mutex_t *mutex, const char *site);
#ifdef PTHREAD_BARRIER_SERIAL_THREAD
int __witnesslane_compiled_pthread_barrier_init(pthread_barrier_t *barrier, const pthread_barrierattr_t *attr,
                                                unsigned count, const char *site);
int __witnesslane_compiled_pthread_barrier_wait(pthread_barrier_t *barrier, const char *site);
int __witnesslane_compiled_pthread_barrier_destroy(pthread_barrier_t *barrier, const char *site);
#endif

#endif
