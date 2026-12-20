#ifndef WITNESS_LOCKS_INTERNAL_H
#define WITNESS_LOCKS_INTERNAL_H

#include <stddef.h>
#include <stdint.h>

#ifdef WL_LINK_WRAP_PTHREAD
extern int __real_pthread_create(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
extern int __real_pthread_join(pthread_t, void **);
extern int __real_pthread_detach(pthread_t);
extern int __real_pthread_mutex_init(pthread_mutex_t *, const pthread_mutexattr_t *);
extern int __real_pthread_mutex_lock(pthread_mutex_t *);
extern int __real_pthread_mutex_trylock(pthread_mutex_t *);
extern int __real_pthread_mutex_unlock(pthread_mutex_t *);
extern int __real_pthread_mutex_destroy(pthread_mutex_t *);
extern int __real_pthread_cond_wait(pthread_cond_t *, pthread_mutex_t *);
extern int __real_pthread_cond_timedwait(pthread_cond_t *, pthread_mutex_t *, const struct timespec *);
extern int __real_pthread_cond_clockwait(pthread_cond_t *, pthread_mutex_t *, clockid_t, const struct timespec *);
#define WL_REAL_PTHREAD_CREATE __real_pthread_create
#define WL_REAL_PTHREAD_JOIN __real_pthread_join
#define WL_REAL_PTHREAD_DETACH __real_pthread_detach
#define WL_REAL_PTHREAD_MUTEX_INIT __real_pthread_mutex_init
#define WL_REAL_PTHREAD_MUTEX_LOCK __real_pthread_mutex_lock
#define WL_REAL_PTHREAD_MUTEX_TRYLOCK __real_pthread_mutex_trylock
#define WL_REAL_PTHREAD_MUTEX_UNLOCK __real_pthread_mutex_unlock
#define WL_REAL_PTHREAD_MUTEX_DESTROY __real_pthread_mutex_destroy
#else
#define WL_REAL_PTHREAD_CREATE pthread_create
#define WL_REAL_PTHREAD_JOIN pthread_join
#define WL_REAL_PTHREAD_DETACH pthread_detach
#define WL_REAL_PTHREAD_MUTEX_INIT pthread_mutex_init
#define WL_REAL_PTHREAD_MUTEX_LOCK pthread_mutex_lock
#define WL_REAL_PTHREAD_MUTEX_TRYLOCK pthread_mutex_trylock
#define WL_REAL_PTHREAD_MUTEX_UNLOCK pthread_mutex_unlock
#define WL_REAL_PTHREAD_MUTEX_DESTROY pthread_mutex_destroy
#endif

#ifdef WL_LINK_WRAP_MALLOC
extern void *__real_malloc(size_t);
extern void *__real_calloc(size_t, size_t);
extern void *__real_realloc(void *, size_t);
extern void __real_free(void *);
#define WL_REAL_MALLOC __real_malloc
#define WL_REAL_CALLOC __real_calloc
#define WL_REAL_REALLOC __real_realloc
#define WL_REAL_FREE __real_free
#else
#define WL_REAL_MALLOC malloc
#define WL_REAL_CALLOC calloc
#define WL_REAL_REALLOC realloc
#define WL_REAL_FREE free
#endif

#if defined(WL_LINK_WRAP_PTHREAD) || defined(__CPPCHECK__)
int __wrap_pthread_create(pthread_t *thread, const pthread_attr_t *attr,
                          void *(*start)(void *), void *argument);
int __wrap_pthread_join(pthread_t thread, void **value);
int __wrap_pthread_detach(pthread_t thread);
int __wrap_pthread_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr);
int __wrap_pthread_mutex_lock(pthread_mutex_t *mutex);
int __wrap_pthread_mutex_trylock(pthread_mutex_t *mutex);
int __wrap_pthread_mutex_unlock(pthread_mutex_t *mutex);
int __wrap_pthread_mutex_destroy(pthread_mutex_t *mutex);
int __wrap_pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *mutex);
int __wrap_pthread_cond_timedwait(pthread_cond_t *cond, pthread_mutex_t *mutex, const struct timespec *deadline);
int __wrap_pthread_cond_clockwait(pthread_cond_t *cond, pthread_mutex_t *mutex, clockid_t clock, const struct timespec *deadline);
#endif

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
WITNESS_LOCKS_INTERNAL void witness_locks_flush_held(void);

// Exported runtime and compiler-inserted hook prototypes
uint64_t witness_thread_token(void);
int witness_thread_bind_next_token(uint64_t token, const char *site);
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
