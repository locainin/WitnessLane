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

#endif
