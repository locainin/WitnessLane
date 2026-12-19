#define _GNU_SOURCE
#define _XOPEN_SOURCE 700
#include "locks.h"
#include "locks-internal.h"
#include "witness.h"
#include "transport.h"

#include <dlfcn.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#ifndef WITNESS_MUTEX_LIMIT
#define WITNESS_MUTEX_LIMIT 65536U
#endif
#define WITNESS_DESTROYED_TOMBSTONES (WITNESS_MUTEX_LIMIT < 4096U ? 256U : 4096U)
#define WITNESS_HIGH_CHURN_THRESHOLD 4000U
#define WITNESS_HELD_STACK_LIMIT 32U
#define WITNESS_MUTEX_BUCKETS 4096U
#define WITNESS_MUTEX_SHARDS 64U

struct lock_entry {
    const void *address;
    size_t size;
    uint64_t id;
    struct lock_entry *next;
    struct lock_entry *older;
    struct lock_entry *newer;
    _Atomic unsigned references;
    _Atomic unsigned handoff_supported;
    _Atomic uint64_t handoff_owner;
    _Atomic uint64_t handoff_sequence;
    int is_default_normal;
    int is_private_special;
    int destroyed;
};

static pthread_mutex_t registry_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t pool_lock = PTHREAD_MUTEX_INITIALIZER;
// Queue changes take the shared lock before a shard, then the pool if needed
#define WITNESS_MUTEX_INIT_4 PTHREAD_MUTEX_INITIALIZER, PTHREAD_MUTEX_INITIALIZER, PTHREAD_MUTEX_INITIALIZER, PTHREAD_MUTEX_INITIALIZER
#define WITNESS_MUTEX_INIT_16 WITNESS_MUTEX_INIT_4, WITNESS_MUTEX_INIT_4, WITNESS_MUTEX_INIT_4, WITNESS_MUTEX_INIT_4
static pthread_mutex_t registry_shards[WITNESS_MUTEX_SHARDS] = {
    WITNESS_MUTEX_INIT_16, WITNESS_MUTEX_INIT_16, WITNESS_MUTEX_INIT_16, WITNESS_MUTEX_INIT_16,
};
#undef WITNESS_MUTEX_INIT_16
#undef WITNESS_MUTEX_INIT_4
static _Atomic int registry_unusable;
static struct lock_entry *registry[WITNESS_MUTEX_BUCKETS];
static struct lock_entry entries[WITNESS_MUTEX_LIMIT];
static struct lock_entry *available_entries;
static unsigned allocated_entries;
static struct lock_entry *oldest_tombstone;
static struct lock_entry *newest_tombstone;
static _Atomic uint64_t next_lock_id;
static _Atomic uint64_t native_records_written;
static unsigned destroyed_tombstones;
static _Thread_local uint64_t sequence;

struct held_lock_slot {
    const void *address;
    size_t size;
    uint64_t id;
    const char *site;
    int emitted;
};
static _Thread_local struct held_lock_slot held_locks[WITNESS_HELD_STACK_LIMIT];
static _Thread_local unsigned held_lock_count;

// Rust's futex word has no allocator or object-lifetime identity here
#define WITNESS_RUST_MUTEX_LIMIT 4096U
struct rust_mutex_entry {
    const void *word;
    const char *site;
    uint64_t id;
    uint64_t owner;
    unsigned pending;
    unsigned releasing;
    int lost;
};
struct rust_mutex_call {
    const void *word;
    const char *site;
    uint64_t id;
};
struct rust_mutex_closed_entry {
    const char *site;
    uintptr_t address;
    uint64_t id;
    int lost;
};
static struct rust_mutex_entry rust_mutexes[WITNESS_RUST_MUTEX_LIMIT];
static unsigned rust_mutex_count;
// Keep one closed identity so a later untracked operation can mark journal loss
static struct rust_mutex_closed_entry rust_mutex_last_closed;
static _Thread_local const char *rust_mutex_site;
static _Thread_local struct rust_mutex_call rust_mutex_pending;
static _Thread_local struct rust_mutex_call rust_mutex_releasing;

void witness_locks_fail(void) {
    witness_lock_recorder_failed();
}

static int lock_registry_mutex(pthread_mutex_t *mutex) {
    if (atomic_load_explicit(&registry_unusable, memory_order_acquire)) return 0;
    if (WL_REAL_PTHREAD_MUTEX_LOCK(mutex) != 0) {
        atomic_store_explicit(&registry_unusable, 1, memory_order_release);
        witness_locks_fail();
        return 0;
    }
    // A failed unlock may have left the registry in an unknown state
    if (atomic_load_explicit(&registry_unusable, memory_order_acquire)) {
        (void)WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
        return 0;
    }
    return 1;
}

static void unlock_registry_mutex(pthread_mutex_t *mutex) {
    if (WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex) != 0) {
        atomic_store_explicit(&registry_unusable, 1, memory_order_release);
        witness_locks_fail();
    }
}

int witness_locks_registry_lock(void) { return lock_registry_mutex(&registry_lock); }
void witness_locks_registry_unlock(void) { unlock_registry_mutex(&registry_lock); }

static uint64_t allocate_lock_id(void) {
    // Rust and pthread observations share one counter without wrapping
    uint64_t id = atomic_load_explicit(&next_lock_id, memory_order_relaxed);
    while (id != UINT64_MAX) {
        if (atomic_compare_exchange_weak_explicit(&next_lock_id, &id, id + 1,
                                                  memory_order_relaxed, memory_order_relaxed)) return id + 1;
    }
    return 0;
}

static unsigned lock_bucket(const void *address) {
    uint64_t hash = (uint64_t)(uintptr_t)address;
    hash ^= hash >> 33;
    hash *= UINT64_C(0xff51afd7ed558ccd);
    hash ^= hash >> 33;
    hash *= UINT64_C(0xc4ceb9fe1a85ec53);
    hash ^= hash >> 33;
    return (unsigned)(hash & (WITNESS_MUTEX_BUCKETS - 1U));
}

static pthread_mutex_t *bucket_mutex(unsigned bucket) {
    return &registry_shards[bucket % WITNESS_MUTEX_SHARDS];
}

static struct lock_entry **find_lock(unsigned bucket, const void *address) {
    struct lock_entry **link = &registry[bucket];
    while (*link != NULL && (*link)->address != address) link = &(*link)->next;
    return link;
}

// Only a closed generation appears in the tombstone queue
static void remove_tombstone(struct lock_entry *entry) {
    if (entry->older != NULL) entry->older->newer = entry->newer;
    else oldest_tombstone = entry->newer;
    if (entry->newer != NULL) entry->newer->older = entry->older;
    else newest_tombstone = entry->older;
    --destroyed_tombstones;
}

static void append_tombstone(struct lock_entry *entry) {
    entry->older = newest_tombstone;
    entry->newer = NULL;
    if (newest_tombstone != NULL) newest_tombstone->newer = entry;
    else oldest_tombstone = entry;
    newest_tombstone = entry;
    ++destroyed_tombstones;
}

int witness_locks_valid_site(const char *site) {
    if (site == NULL) return 0;
    size_t length = 0;
    for (const unsigned char *ch = (const unsigned char *)site; *ch != 0; ++ch) {
        if (++length > 63 || !((*ch >= 'a' && *ch <= 'z') ||
                              (*ch >= '0' && *ch <= '9') || *ch == '-')) return 0;
    }
    return length > 0;
}

uint64_t witness_locks_next_sequence(void) {
    if (sequence == UINT64_MAX) { witness_locks_fail(); return 0; }
    return ++sequence;
}

void witness_locks_write_record(const char *line, int length, size_t capacity) {
    if (length < 0 || (size_t)length >= capacity) { witness_locks_fail(); return; }
    // Publication has no application cancellation point
    if (witness_transport_write(WITNESS_CHANNEL_NATIVE, line, (size_t)length) != 0) {
        if (witness_transport_legacy()) witness_locks_fail();
        witness_record_dropped();
    } else {
        atomic_fetch_add_explicit(&native_records_written, 1, memory_order_relaxed);
    }
}

static void record_field_address(const char *kind, const char *site, uint64_t id,
                                 uintptr_t address, size_t size, int status, const char *mode,
                                 const char *token_field, uint64_t token, int handoff) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (!witness_thread_registered()) witness_record_dropped();
    if (!witness_locks_valid_site(site)) { witness_locks_fail(); errno = saved_errno; return; }
    char line[512];
    char mode_field[64] = "";
    char token_text[64] = "";
    if (mode != NULL) {
        int mode_length = snprintf(mode_field, sizeof(mode_field), ",\"mode\":\"%s\"", mode);
        if (mode_length < 0 || (size_t)mode_length >= sizeof(mode_field)) { witness_locks_fail(); errno = saved_errno; return; }
    }
    if (token_field != NULL) {
        int token_length = snprintf(token_text, sizeof(token_text), ",\"%s\":\"%" PRIu64 "\"", token_field, token);
        if (token_length < 0 || (size_t)token_length >= sizeof(token_text)) { witness_locks_fail(); errno = saved_errno; return; }
    }
    uint64_t current_sequence = witness_locks_next_sequence();
    if (current_sequence == 0) { errno = saved_errno; return; }
    uint64_t order = witness_observation_order();
    int length = snprintf(line, sizeof(line),
        "{\"kind\":\"%s\",\"site\":\"%s\",\"pid\":\"%" PRIuMAX "\",\"tid\":\"%" PRIu64
        "\",\"seq\":\"%" PRIu64 "\",\"lockId\":\"%" PRIu64
        "\",\"address\":\"%" PRIuPTR "\",\"size\":\"%zu\",\"status\":\"%d\"%s%s%s,\"observationOrder\":\"%" PRIu64 "\"}\n",
        kind, site, (uintmax_t)witness_process_id(), witness_thread_id(), current_sequence, id, address, size, status, mode_field,
        handoff ? ",\"handoff\":\"normal-private-v1\"" : "", token_text, order);
    witness_locks_write_record(line, length, sizeof(line));
    errno = saved_errno;
}

static void record_field(const char *kind, const char *site, uint64_t id,
                         const void *address, size_t size, int status, const char *mode,
                         const char *token_field, uint64_t token, int handoff) {
    record_field_address(kind, site, id, (uintptr_t)address, size, status, mode, token_field, token, handoff);
}

static void record(const char *kind, const char *site, uint64_t id,
                   const void *address, size_t size, int status, const char *mode) {
    record_field(kind, site, id, address, size, status, mode, NULL, 0, 0);
}

static struct rust_mutex_entry *rust_mutex_find(const void *word) {
    for (unsigned index = 0; index < rust_mutex_count; ++index) {
        if (rust_mutexes[index].word == word) return &rust_mutexes[index];
    }
    return NULL;
}

static void rust_mutex_loss_marker(const char *site, uint64_t id, uintptr_t address) {
    record_field_address("lock-coverage-lost", site, id, address, sizeof(uint32_t), 1, NULL, NULL, 0, 0);
    witness_record_dropped();
}

// A loss marker prevents a stopped snapshot from using stale ownership
static void rust_mutex_lost(struct rust_mutex_entry *entry) {
    if (entry->lost) return;
    entry->lost = 1;
    entry->owner = 0;
    rust_mutex_loss_marker(entry->site, entry->id, (uintptr_t)entry->word);
}

static void rust_mutex_untracked_loss(const void *word) {
    struct rust_mutex_entry *entry = rust_mutex_find(word);
    if (entry == NULL && rust_mutex_count != 0) entry = &rust_mutexes[0];
    if (entry != NULL) rust_mutex_lost(entry);
    else if (rust_mutex_last_closed.id != 0) {
        if (!rust_mutex_last_closed.lost) {
            rust_mutex_last_closed.lost = 1;
            rust_mutex_loss_marker(rust_mutex_last_closed.site, rust_mutex_last_closed.id, rust_mutex_last_closed.address);
        }
    } else witness_locks_fail();
}

static void rust_mutex_end_if_idle(struct rust_mutex_entry *entry, const char *site) {
    if (entry->pending != 0 || entry->owner != 0 || entry->releasing != 0) return;
    // Closing an observation is not a claim that the Rust object was dropped
    record("lock-observation-end", site, entry->id, entry->word, sizeof(uint32_t), 0, NULL);
    rust_mutex_last_closed = (struct rust_mutex_closed_entry){
        .site = entry->site, .address = (uintptr_t)entry->word, .id = entry->id,
    };
    *entry = rust_mutexes[--rust_mutex_count];
}

void __wl_rust_mutex_site(const char *site) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (site != NULL) witness_register_thread(site);
    rust_mutex_site = site;
    errno = saved_errno;
}

uint64_t __wl_rust_mutex_request(const void *word, int blocking) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return 0;
    const char *site = rust_mutex_site;
    rust_mutex_site = NULL;
    if (site == NULL) {
        site = blocking ? "wl-wrap-rust-mutex-lock" : "wl-wrap-rust-mutex-trylock";
    }
    witness_register_thread(site);
    if (!witness_locks_valid_site(site) || word == NULL || (uintptr_t)word % sizeof(uint32_t) != 0 ||
        (blocking != 0 && blocking != 1) || rust_mutex_pending.id != 0) {
        if (!witness_locks_registry_lock()) { errno = saved_errno; return 0; }
        rust_mutex_untracked_loss(rust_mutex_pending.id != 0 ? rust_mutex_pending.word : word);
        rust_mutex_pending = (struct rust_mutex_call){0};
        witness_locks_registry_unlock();
        errno = saved_errno;
        return 0;
    }
    if (!witness_locks_registry_lock()) { errno = saved_errno; return 0; }
    struct rust_mutex_entry *entry = rust_mutex_find(word);
    if (entry == NULL && rust_mutex_count < WITNESS_RUST_MUTEX_LIMIT) {
        uint64_t id = allocate_lock_id();
        if (id != 0) {
            entry = &rust_mutexes[rust_mutex_count++];
            *entry = (struct rust_mutex_entry){ .word = word, .site = site, .id = id };
            record("lock-created", site, entry->id, word, sizeof(uint32_t), 0, "rust-std-mutex");
        }
    }
    uint64_t id = 0;
    if (entry == NULL) {
        // Stop journal qualification when an address can no longer be tracked
        rust_mutex_untracked_loss(word);
    }
    if (entry != NULL && !entry->lost && entry->pending == UINT_MAX) rust_mutex_lost(entry);
    if (entry != NULL && !entry->lost) {
        id = entry->id;
        ++entry->pending;
        rust_mutex_pending = (struct rust_mutex_call){ .word = word, .site = site, .id = id };
        record(blocking ? "lock-request" : "lock-try-request", site, id, word, sizeof(uint32_t), 0, NULL);
    }
    witness_locks_registry_unlock();
    errno = saved_errno;
    return id;
}

void __wl_rust_mutex_result(uint64_t id, const void *word, int acquired) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (!witness_locks_registry_lock()) { errno = saved_errno; return; }
    struct rust_mutex_entry *entry = rust_mutex_find(word);
    if (id == 0) {
        if (acquired && entry != NULL) rust_mutex_lost(entry);
    } else if (rust_mutex_pending.id != id || rust_mutex_pending.word != word ||
               (acquired != 0 && acquired != 1) || entry == NULL || entry->id != id) {
        rust_mutex_untracked_loss(rust_mutex_pending.id != 0 ? rust_mutex_pending.word : word);
        rust_mutex_pending = (struct rust_mutex_call){0};
    } else {
        const char *site = rust_mutex_pending.site;
        rust_mutex_pending = (struct rust_mutex_call){0};
        if (!entry->lost && (entry->pending == 0 || (acquired && entry->owner != 0))) rust_mutex_lost(entry);
        else if (!entry->lost) {
            --entry->pending;
            if (acquired) {
                entry->owner = witness_thread_id();
                entry->site = site;
            }
            record(acquired ? "lock-acquired" : "lock-failed", site, id, word, sizeof(uint32_t), acquired ? 0 : 1, NULL);
            rust_mutex_end_if_idle(entry, site);
        }
    }
    witness_locks_registry_unlock();
    errno = saved_errno;
}

void __wl_rust_mutex_release(const void *word) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (!witness_locks_registry_lock()) { errno = saved_errno; return; }
    struct rust_mutex_entry *entry = rust_mutex_find(word);
    if (entry != NULL && !entry->lost && entry->owner == witness_thread_id()) {
        if (rust_mutex_releasing.id != 0 || entry->releasing == UINT_MAX) {
            struct rust_mutex_entry *pending = rust_mutex_find(rust_mutex_releasing.word);
            if (pending != NULL) rust_mutex_lost(pending);
            rust_mutex_lost(entry);
            rust_mutex_releasing = (struct rust_mutex_call){0};
        } else {
            rust_mutex_releasing = (struct rust_mutex_call){ .word = word, .site = entry->site, .id = entry->id };
            ++entry->releasing;
            record("lock-release-start", entry->site, entry->id, word, sizeof(uint32_t), 0, NULL);
            entry->owner = 0;
        }
    } else if (entry != NULL && !entry->lost && entry->owner != 0) rust_mutex_lost(entry);
    witness_locks_registry_unlock();
    errno = saved_errno;
}

void __wl_rust_mutex_released(const void *word) {
    int saved_errno = errno;
    if (!witness_recording_allowed()) return;
    if (!witness_locks_registry_lock()) { errno = saved_errno; return; }
    struct rust_mutex_call pending = rust_mutex_releasing;
    rust_mutex_releasing = (struct rust_mutex_call){0};
    if (pending.id != 0) {
        struct rust_mutex_entry *entry = rust_mutex_find(pending.word);
        if (entry == NULL || entry->id != pending.id || pending.word != word || entry->releasing == 0) {
            rust_mutex_untracked_loss(pending.word);
        } else if (!entry->lost) {
            --entry->releasing;
            record("lock-released", pending.site, pending.id, pending.word, sizeof(uint32_t), 0, NULL);
            rust_mutex_end_if_idle(entry, pending.site);
        }
    }
    witness_locks_registry_unlock();
    errno = saved_errno;
}

static struct lock_entry *allocate_lock_entry(void) {
    // Fixed storage avoids calling the target allocator from a recorder lock
    if (!lock_registry_mutex(&pool_lock)) return NULL;
    struct lock_entry *entry = available_entries;
    if (entry != NULL) available_entries = entry->next;
    else if (allocated_entries < WITNESS_MUTEX_LIMIT) entry = &entries[allocated_entries++];
    unlock_registry_mutex(&pool_lock);
    if (entry == NULL) witness_locks_fail();
    return entry;
}

static void release_lock_entry(struct lock_entry *entry) {
    if (atomic_fetch_sub_explicit(&entry->references, 1U, memory_order_release) != 1U) return;
    int saved_errno = errno;
    // A slot can be reused only after every observer has released its reference
    atomic_thread_fence(memory_order_acquire);
    if (lock_registry_mutex(&pool_lock)) {
        entry->next = available_entries;
        available_entries = entry;
        unlock_registry_mutex(&pool_lock);
    }
    errno = saved_errno;
}

static struct lock_entry *lock_identity(const void *address, size_t size, const char *site,
                                        const char *mode, int handoff, int initializing, int closed) {
    int saved_errno = errno;
    witness_register_thread(site);
    struct lock_entry *unused = NULL;
    struct lock_entry *entry = NULL;
    unsigned bucket = lock_bucket(address);
    pthread_mutex_t *shard = bucket_mutex(bucket);
    int tombstones_locked = 0;
retry:
    if (!lock_registry_mutex(shard)) { entry = NULL; goto done_without_shard; }
    struct lock_entry **link = find_lock(bucket, address);
    entry = *link;
    if (entry != NULL && entry->destroyed && (initializing || entry->size != size || !closed)) {
        // Queue changes take the common lock before the address shard
        if (!tombstones_locked) {
            unlock_registry_mutex(shard);
            if (!witness_locks_registry_lock()) { entry = NULL; goto done_without_shard; }
            tombstones_locked = 1;
            goto retry;
        }
        // An unqualified address may belong to a different lifetime
        if (!initializing) {
            record("lock-coverage-lost", site, entry->id, entry->address, entry->size, 1, NULL);
            witness_record_dropped();
        }
        *link = entry->next;
        remove_tombstone(entry);
        release_lock_entry(entry);
        entry = NULL;
    }
    if (entry == NULL) {
        entry = allocate_lock_entry();
        if (entry == NULL) goto done;
        uint64_t id = allocate_lock_id();
        if (id == 0) {
            witness_locks_fail();
            *entry = (struct lock_entry){ .references = 1U };
            unused = entry;
            entry = NULL;
            goto done;
        }
        *entry = (struct lock_entry){ .address = address, .size = size, .id = id, .next = *link,
                                      .references = 1U, .handoff_supported = handoff ? 1U : 0U,
                                      .handoff_owner = 0, .handoff_sequence = 0,
                                      .is_default_normal = handoff ? 1 : 0,
                                      .is_private_special = !strcmp(mode, "pthread-recursive") ||
                                                            !strcmp(mode, "pthread-errorcheck"),
                                      .destroyed = 0 };
        *link = entry;
        // Static initializers become visible at their first observed operation
        record_field("lock-created", site, entry->id, address, size, 0, mode, NULL, 0, handoff);
    } else if (entry->size != size) {
        witness_locks_fail();
        entry = NULL;
        goto done;
    }
    // Pin the selected generation before dropping the registry's protection
    if (atomic_load_explicit(&entry->references, memory_order_relaxed) == UINT_MAX) {
        witness_locks_fail();
        entry = NULL;
        goto done;
    }
    atomic_fetch_add_explicit(&entry->references, 1U, memory_order_relaxed);
done:
    unlock_registry_mutex(shard);
done_without_shard:
    if (tombstones_locked) witness_locks_registry_unlock();
    if (unused != NULL) release_lock_entry(unused);
    errno = saved_errno;
    return entry;
}

static void invalidate_handoff(struct lock_entry *entry, const char *site) {
    atomic_store_explicit(&entry->handoff_supported, 0U, memory_order_relaxed);
    record("lock-coverage-lost", site, entry->id, entry->address, entry->size, 1, NULL);
}

// A syntax-selected mutex is not qualified until the compiler checks every use
static void lose_mutex_coverage(const pthread_mutex_t *mutex, const char *site) {
    struct lock_entry *entry = lock_identity(mutex, sizeof(*mutex), site, "pthread-unknown", 0, 0, 0);
    if (entry == NULL) return;
    invalidate_handoff(entry, site);
    release_lock_entry(entry);
}

static void forget_lock(const void *address, size_t size, uint64_t id, const char *site) {
    int saved_errno = errno;
    struct lock_entry *evicted = NULL;
    if (!witness_locks_registry_lock()) { errno = saved_errno; return; }
    unsigned bucket = lock_bucket(address);
    pthread_mutex_t *shard = bucket_mutex(bucket);
    if (!lock_registry_mutex(shard)) goto done_without_shard;
    struct lock_entry *entry = *find_lock(bucket, address);
    if (entry != NULL && entry->id == id && entry->size == size) {
        record("lock-destroyed", site, entry->id, address, size, 0, NULL);
        atomic_store_explicit(&entry->handoff_supported, 0U, memory_order_relaxed);
        atomic_store_explicit(&entry->handoff_owner, 0, memory_order_relaxed);
        if (!entry->destroyed) {
            // Retain a bounded tombstone so post-destroy calls keep the destroyed lockId
            entry->destroyed = 1;
            append_tombstone(entry);
        }
    }
    unlock_registry_mutex(shard);
    if (destroyed_tombstones > WITNESS_DESTROYED_TOMBSTONES) {
        evicted = oldest_tombstone;
        unsigned old_bucket = lock_bucket(evicted->address);
        pthread_mutex_t *old_shard = bucket_mutex(old_bucket);
        if (!lock_registry_mutex(old_shard)) { evicted = NULL; goto done_without_shard; }
        struct lock_entry **link = find_lock(old_bucket, evicted->address);
        *link = evicted->next;
        remove_tombstone(evicted);
        unlock_registry_mutex(old_shard);
    }
done_without_shard:
    witness_locks_registry_unlock();
    if (evicted != NULL) release_lock_entry(evicted);
    errno = saved_errno;
}

static uint64_t known_lock_id(const void *address, size_t size, const char *site, int closed) {
    int saved_errno = errno;
    struct lock_entry *retired = NULL;
    unsigned bucket = lock_bucket(address);
    pthread_mutex_t *shard = bucket_mutex(bucket);
    int tombstones_locked = 0;
    uint64_t id = 0;
retry:
    if (!lock_registry_mutex(shard)) goto done;
    struct lock_entry **link = find_lock(bucket, address);
    struct lock_entry *entry = *link;
    if (entry != NULL && entry->size != size) entry = NULL;
    if (entry != NULL && entry->destroyed && !closed) {
        if (!tombstones_locked) {
            unlock_registry_mutex(shard);
            if (!witness_locks_registry_lock()) goto done;
            tombstones_locked = 1;
            goto retry;
        }
        // A destroy call alone cannot prove that storage still holds the same mutex
        record("lock-coverage-lost", site, entry->id, address, size, 1, NULL);
        witness_record_dropped();
        *link = entry->next;
        remove_tombstone(entry);
        retired = entry;
        entry = NULL;
    }
    id = entry == NULL ? 0 : entry->id;
    unlock_registry_mutex(shard);
done:
    if (tombstones_locked) witness_locks_registry_unlock();
    if (retired != NULL) release_lock_entry(retired);
    errno = saved_errno;
    return id;
}

static void record_failed_destroy(const void *address, size_t size, uint64_t id, const char *site, int status) {
    if (id == 0) return;
    int saved_errno = errno;
    unsigned bucket = lock_bucket(address);
    pthread_mutex_t *shard = bucket_mutex(bucket);
    if (!lock_registry_mutex(shard)) { errno = saved_errno; return; }
    const struct lock_entry *entry = *find_lock(bucket, address);
    if (entry != NULL && entry->size == size && entry->id == id) {
        record("lock-destroy-failed", site, id, address, size, status, NULL);
    }
    unlock_registry_mutex(shard);
    errno = saved_errno;
}

static void witness_lock_result(uint64_t id, const void *address, size_t size, const char *site,
                         int acquired, int status) {
    record(acquired ? "lock-acquired" : "lock-failed", site, id, address, size, status, NULL);
}

static void witness_lock_release(uint64_t id, const void *address, size_t size, const char *site) {
    // Recording first avoids claiming ownership after the native unlock
    record("lock-release-start", site, id, address, size, 0, NULL);
}

static void witness_lock_released(uint64_t id, const void *address, size_t size, const char *site) {
    record("lock-released", site, id, address, size, 0, NULL);
}

static const char *mutex_mode(const pthread_mutexattr_t *attr, int *handoff) {
    *handoff = 0;
    if (attr == NULL) {
        *handoff = 1;
        return "pthread-default";
    }
    int type, shared, robust, protocol;
    if (pthread_mutexattr_gettype(attr, &type) != 0 ||
        pthread_mutexattr_getpshared(attr, &shared) != 0 || shared != PTHREAD_PROCESS_PRIVATE ||
        pthread_mutexattr_getrobust(attr, &robust) != 0 || robust != PTHREAD_MUTEX_STALLED ||
        pthread_mutexattr_getprotocol(attr, &protocol) != 0 || protocol != PTHREAD_PRIO_NONE) return "pthread-unknown";
    if (type == PTHREAD_MUTEX_NORMAL) {
        *handoff = 1;
        return "pthread-normal";
    }
    if (type == PTHREAD_MUTEX_RECURSIVE) return "pthread-recursive";
    if (type == PTHREAD_MUTEX_ERRORCHECK) return "pthread-errorcheck";
    return "pthread-unknown";
}

int witness_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
    int result = WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
    if (result == 0) {
        int saved_errno = errno;
        int handoff;
        const char *mode = mutex_mode(attr, &handoff);
        struct lock_entry *entry = lock_identity(mutex, sizeof(*mutex), site, mode, handoff, 1, 0);
        if (entry != NULL) release_lock_entry(entry);
        errno = saved_errno;
    }
    return result;
}

static int high_churn_active(void) {
    return atomic_load_explicit(&native_records_written, memory_order_relaxed) >= WITNESS_HIGH_CHURN_THRESHOLD;
}

static void held_lock_push(const void *address, size_t size, uint64_t id, const char *site, int emitted) {
    if (held_lock_count < WITNESS_HELD_STACK_LIMIT) {
        held_locks[held_lock_count++] = (struct held_lock_slot){ address, size, id, site, emitted };
    }
}

static int held_lock_pop(const void *address, uint64_t id, int *was_emitted) {
    for (unsigned idx = held_lock_count; idx > 0; --idx) {
        const struct held_lock_slot *slot = &held_locks[idx - 1];
        if (slot->address == address && slot->id == id) {
            *was_emitted = slot->emitted;
            for (unsigned shift = idx - 1; shift + 1 < held_lock_count; ++shift) {
                held_locks[shift] = held_locks[shift + 1];
            }
            --held_lock_count;
            return 1;
        }
    }
    return 0;
}

void witness_locks_flush_held(void) {
    for (unsigned idx = 0; idx < held_lock_count; ++idx) {
        struct held_lock_slot *slot = &held_locks[idx];
        if (!slot->emitted) {
            record("lock-request", slot->site, slot->id, slot->address, slot->size, 0, NULL);
            record("lock-acquired", slot->site, slot->id, slot->address, slot->size, 0, NULL);
            slot->emitted = 1;
        }
    }
}

static int mutex_destroy(pthread_mutex_t *mutex, const char *site, int closed) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
    witness_register_thread(site);
    uint64_t id = known_lock_id(mutex, sizeof(*mutex), site, closed);
    if (id == 0 && closed) {
        // Materialize a statically initialized closed mutex before destroying it so double-destroy is recorded
        struct lock_entry *created = lock_identity(mutex, sizeof(*mutex), site, "pthread-default", 1, 0, 1);
        if (created != NULL) {
            id = created->id;
            release_lock_entry(created);
        }
    }
    int result = WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
    if (result == 0) forget_lock(mutex, sizeof(*mutex), id, site);
    else record_failed_destroy(mutex, sizeof(*mutex), id, site, result);
    return result;
}

int witness_mutex_destroy(pthread_mutex_t *mutex, const char *site) {
    return mutex_destroy(mutex, site, 0);
}

static struct lock_entry *peek_lock(const void *address, size_t size, const char *site, int destroyed) {
    int saved_errno = errno;
    witness_register_thread(site);
    struct lock_entry *entry = NULL;
    unsigned bucket = lock_bucket(address);
    pthread_mutex_t *shard = bucket_mutex(bucket);
    if (lock_registry_mutex(shard)) {
        struct lock_entry *found = *find_lock(bucket, address);
        if (found != NULL && found->destroyed == destroyed && found->size == size &&
            atomic_load_explicit(&found->references, memory_order_relaxed) != UINT_MAX) {
            atomic_fetch_add_explicit(&found->references, 1U, memory_order_relaxed);
            entry = found;
        }
        unlock_registry_mutex(shard);
    }
    errno = saved_errno;
    return entry;
}

// Both an explicit lock and a returning condition wait own the mutex at this point
static void mutex_acquired(struct lock_entry *entry, const char *site) {
    atomic_store_explicit(&entry->handoff_owner, witness_thread_id(), memory_order_relaxed);
    held_lock_push(entry->address, entry->size, entry->id, site, 1);
    if (atomic_load_explicit(&entry->handoff_supported, memory_order_relaxed)) {
        record_field("lock-acquired", site, entry->id, entry->address, entry->size, 0, NULL,
                     "predecessorToken", atomic_load_explicit(&entry->handoff_sequence, memory_order_relaxed), 0);
    } else witness_lock_result(entry->id, entry->address, entry->size, site, 1, 0);
}

static int mutex_acquire(pthread_mutex_t *mutex, const char *site, const char *mode, int handoff, int blocking, int closed) {
    if (!witness_recording_allowed()) return blocking ? WL_REAL_PTHREAD_MUTEX_LOCK(mutex) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
    if (!closed) {
        struct lock_entry *tombstone = peek_lock(mutex, sizeof(*mutex), site, 1);
        if (tombstone != NULL) {
            int result = blocking ? WL_REAL_PTHREAD_MUTEX_LOCK(mutex) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
            if (result == EINVAL) {
                record(blocking ? "lock-request" : "lock-try-request", site, tombstone->id, mutex, sizeof(*mutex), 0, NULL);
                witness_lock_result(tombstone->id, mutex, sizeof(*mutex), site, 0, result);
                release_lock_entry(tombstone);
                return result;
            }
            release_lock_entry(tombstone);
            struct lock_entry *entry = lock_identity(mutex, sizeof(*mutex), site, mode, handoff, 0, 0);
            if (entry == NULL) return result;
            uint64_t id = entry->id;
            record(blocking ? "lock-request" : "lock-try-request", site, id, mutex, sizeof(*mutex), 0, NULL);
            if (result == 0) atomic_store_explicit(&entry->handoff_owner, witness_thread_id(), memory_order_relaxed);
            if (result == 0 && atomic_load_explicit(&entry->handoff_supported, memory_order_relaxed) != 0) {
                record_field("lock-acquired", site, id, mutex, sizeof(*mutex), 0, NULL,
                             "predecessorToken", atomic_load_explicit(&entry->handoff_sequence, memory_order_relaxed), 0);
            } else witness_lock_result(id, mutex, sizeof(*mutex), site, result == 0 || result == EOWNERDEAD, result);
            release_lock_entry(entry);
            return result;
        }
    }
    struct lock_entry *entry = lock_identity(mutex, sizeof(*mutex), site, mode, handoff, 0, closed);
    if (entry == NULL) return blocking ? WL_REAL_PTHREAD_MUTEX_LOCK(mutex) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
    uint64_t id = entry->id;
    // Under heavy lock churn, avoid exhausting the 2 MiB native journal on brief uncontended locks,
    // while flushing held locks before any genuine blocking wait so live deadlocks stay observable.
    if (blocking && closed && entry->is_default_normal && high_churn_active() &&
        held_lock_count < WITNESS_HELD_STACK_LIMIT) {
        int quick = WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
        if (quick == EBUSY) {
            struct timespec pause = { 0, 100000L };
            (void)nanosleep(&pause, NULL);
            quick = WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
        }
        if (quick == 0) {
            atomic_store_explicit(&entry->handoff_supported, 0U, memory_order_relaxed);
            atomic_store_explicit(&entry->handoff_owner, witness_thread_id(), memory_order_relaxed);
            witness_record_dropped();
            held_lock_push(mutex, sizeof(*mutex), id, site, 0);
            release_lock_entry(entry);
            return 0;
        }
        // Real contention or self-relock: flush any deferred held locks before blocking
        witness_locks_flush_held();
    } else if (blocking) {
        witness_locks_flush_held();
    }
    // A try-lock attempt cannot wait, even if capture stops before its result
    record(blocking ? "lock-request" : "lock-try-request", site, id, mutex, sizeof(*mutex), 0, NULL);
    int result = blocking ? WL_REAL_PTHREAD_MUTEX_LOCK(mutex) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
    // A robust mutex is owned even when its previous owner died
    if (result == 0) mutex_acquired(entry, site);
    else witness_lock_result(id, mutex, sizeof(*mutex), site, result == EOWNERDEAD, result);
    release_lock_entry(entry);
    return result;
}

// Reserve the token while the caller still owns the application mutex
static uint64_t begin_handoff(struct lock_entry *entry, const char *site) {
    uint64_t previous = atomic_load_explicit(&entry->handoff_sequence, memory_order_relaxed);
    if (previous == UINT64_MAX) return 0;
    uint64_t token = previous + 1;
    atomic_store_explicit(&entry->handoff_sequence, token, memory_order_relaxed);
    record_field("lock-release-start", site, entry->id, entry->address, entry->size, 0, NULL, "releaseToken", token, 0);
    return token;
}

static void finish_handoff(const struct lock_entry *entry, const char *site, uint64_t token, int result) {
    record_field(result ? "lock-release-failed" : "lock-released", site, entry->id,
                 entry->address, entry->size, result, NULL, "releaseToken", token, 0);
}

static int mutex_unlock(pthread_mutex_t *mutex, const char *site, const char *mode, int handoff, int closed) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
    if (!closed) {
        struct lock_entry *tombstone = peek_lock(mutex, sizeof(*mutex), site, 1);
        if (tombstone != NULL) {
            int result = WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
            if (result == EINVAL) {
                witness_lock_release(tombstone->id, mutex, sizeof(*mutex), site);
                record("lock-release-failed", site, tombstone->id, mutex, sizeof(*mutex), result, NULL);
                release_lock_entry(tombstone);
                return result;
            }
            release_lock_entry(tombstone);
            struct lock_entry *entry = lock_identity(mutex, sizeof(*mutex), site, mode, handoff, 0, 0);
            if (entry == NULL) return result;
            uint64_t id = entry->id;
            atomic_store_explicit(&entry->handoff_supported, 0U, memory_order_relaxed);
            witness_lock_release(id, mutex, sizeof(*mutex), site);
            if (result != 0) record("lock-release-failed", site, id, mutex, sizeof(*mutex), result, NULL);
            else witness_lock_released(id, mutex, sizeof(*mutex), site);
            release_lock_entry(entry);
            return result;
        }
    }
    struct lock_entry *entry = lock_identity(mutex, sizeof(*mutex), site, mode, handoff, 0, closed);
    if (entry == NULL) return WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
    uint64_t id = entry->id;
    int was_emitted = 1;
    int popped = held_lock_pop(mutex, id, &was_emitted);
    if (popped && !was_emitted) {
        uint64_t caller = witness_thread_id();
        if (atomic_load_explicit(&entry->handoff_owner, memory_order_relaxed) == caller) {
            atomic_store_explicit(&entry->handoff_owner, 0, memory_order_relaxed);
        }
        int result = WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
        release_lock_entry(entry);
        return result;
    }
    uint64_t caller = witness_thread_id();
    int owned = atomic_load_explicit(&entry->handoff_owner, memory_order_relaxed) == caller;
    int tracked = atomic_load_explicit(&entry->handoff_supported, memory_order_relaxed) != 0;
    uint64_t token = owned && tracked ? begin_handoff(entry, site) : 0;
    if (!token) {
        atomic_store_explicit(&entry->handoff_supported, 0U, memory_order_relaxed);
        // Closed storage has no unobserved mutator, so the caller's missing ownership is evidence
        if (!owned && tracked && closed) {
            record_field("lock-release-start", site, id, mutex, sizeof(*mutex), 0, NULL, "unowned", 1, 0);
        } else witness_lock_release(id, mutex, sizeof(*mutex), site);
    }
    // Only the recorded owner may retire its ownership before the native call
    if (owned) atomic_store_explicit(&entry->handoff_owner, 0, memory_order_relaxed);
    int result = WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
    if (result != 0) atomic_store_explicit(&entry->handoff_supported, 0U, memory_order_relaxed);
    if (token) finish_handoff(entry, site, token, result);
    else if (result != 0) record("lock-release-failed", site, id, mutex, sizeof(*mutex), result, NULL);
    else witness_lock_released(id, mutex, sizeof(*mutex), site);
    release_lock_entry(entry);
    return result;
}

int witness_mutex_lock(pthread_mutex_t *mutex, const char *site) {
#ifdef WL_LINK_WRAP_PTHREAD
    return mutex_acquire(mutex, site, "pthread-default", 1, 1, 1);
#else
    return mutex_acquire(mutex, site, "pthread-unknown", 0, 1, 0);
#endif
}

int witness_mutex_unlock(pthread_mutex_t *mutex, const char *site) {
#ifdef WL_LINK_WRAP_PTHREAD
    return mutex_unlock(mutex, site, "pthread-default", 1, 1);
#else
    return mutex_unlock(mutex, site, "pthread-unknown", 0, 0);
#endif
}

int witness_mutex_lock_default(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_LOCK(mutex);
#ifdef WL_LINK_WRAP_PTHREAD
    return mutex_acquire(mutex, site, "pthread-default", 1, 1, 1);
#else
    lose_mutex_coverage(mutex, site);
    return mutex_acquire(mutex, site, "pthread-unknown", 0, 1, 0);
#endif
}

int witness_mutex_unlock_default(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
#ifdef WL_LINK_WRAP_PTHREAD
    return mutex_unlock(mutex, site, "pthread-default", 1, 1);
#else
    lose_mutex_coverage(mutex, site);
    return mutex_unlock(mutex, site, "pthread-unknown", 0, 0);
#endif
}

#if defined(__GLIBC__) && defined(__x86_64__)
// Check the linked functions, including attribute reads, without invoking them
#define PROVIDER(symbol) witness_function_provider(&(__typeof__(symbol) *){symbol}, sizeof(&(symbol)))
int witness_locks_qualified_thread_provider(int joining) {
    int saved_errno = errno;
    const void *libc = witness_glibc_provider();
    // The journal depends on the same registry and output functions as the wrapper
    int qualified = libc && PROVIDER(dlopen) == libc && PROVIDER(dlinfo) == libc && PROVIDER(dlclose) == libc &&
        PROVIDER(dladdr) == libc && PROVIDER(WL_REAL_PTHREAD_MUTEX_LOCK) == libc && PROVIDER(WL_REAL_PTHREAD_MUTEX_UNLOCK) == libc &&
        PROVIDER(WL_REAL_CALLOC) == libc && PROVIDER(WL_REAL_FREE) == libc &&
        PROVIDER(getpid) == libc && PROVIDER(snprintf) == libc && PROVIDER(write) == libc && PROVIDER(syscall) == libc &&
        (joining ? PROVIDER(WL_REAL_PTHREAD_JOIN) == libc : PROVIDER(WL_REAL_PTHREAD_CREATE) == libc);
    errno = saved_errno;
    return qualified;
}

int witness_locks_qualified_barrier_profile(void) {
    static _Atomic unsigned checked;
    unsigned result = atomic_load_explicit(&checked, memory_order_relaxed);
    if (!result) {
        int saved_errno = errno;
        const void *libc = witness_glibc_provider();
        result = libc && PROVIDER(pthread_barrier_init) == libc && PROVIDER(pthread_barrier_wait) == libc &&
            PROVIDER(pthread_barrier_destroy) == libc && PROVIDER(pthread_barrierattr_getpshared) == libc ? 1U : 2U;
        atomic_store_explicit(&checked, result, memory_order_relaxed);
        errno = saved_errno;
    }
    return result == 1U;
}

static int compiled_pthread_profile(void) {
    static _Atomic unsigned checked;
    unsigned result = atomic_load_explicit(&checked, memory_order_relaxed);
    if (!result) {
        int saved_errno = errno;
        const void *libc = witness_glibc_provider();
        result = libc && PROVIDER(WL_REAL_PTHREAD_MUTEX_INIT) == libc && PROVIDER(WL_REAL_PTHREAD_MUTEX_LOCK) == libc &&
            PROVIDER(WL_REAL_PTHREAD_MUTEX_UNLOCK) == libc && PROVIDER(WL_REAL_PTHREAD_MUTEX_DESTROY) == libc &&
            PROVIDER(pthread_mutexattr_gettype) == libc && PROVIDER(pthread_mutexattr_getpshared) == libc &&
            PROVIDER(pthread_mutexattr_getrobust) == libc && PROVIDER(pthread_mutexattr_getprotocol) == libc ? 1U : 2U;
        atomic_store_explicit(&checked, result, memory_order_relaxed);
        errno = saved_errno;
    }
    return result == 1U;
}

static int qualified_trylock(void) {
    static _Atomic unsigned checked;
    unsigned result = atomic_load_explicit(&checked, memory_order_relaxed);
    if (!result) {
        int saved_errno = errno;
        const void *libc = witness_glibc_provider();
        result = compiled_pthread_profile() && libc != NULL && PROVIDER(WL_REAL_PTHREAD_MUTEX_TRYLOCK) == libc ? 1U : 2U;
        atomic_store_explicit(&checked, result, memory_order_relaxed);
        errno = saved_errno;
    }
    return result == 1U;
}

static int rust_custody_provider(void) {
    static _Atomic unsigned checked;
    unsigned result = atomic_load_explicit(&checked, memory_order_relaxed);
    if (!result) {
        int saved_errno = errno;
        const void *libc = witness_glibc_provider();
        // Replacements can retain the allocation itself or the sorter's borrowed context
        result = libc && PROVIDER(qsort_r) == libc && PROVIDER(WL_REAL_MALLOC) == libc &&
            PROVIDER(WL_REAL_CALLOC) == libc && PROVIDER(WL_REAL_REALLOC) == libc && PROVIDER(WL_REAL_FREE) == libc &&
            PROVIDER(posix_memalign) == libc && qualified_trylock() ? 1U : 2U;
        atomic_store_explicit(&checked, result, memory_order_relaxed);
        errno = saved_errno;
    }
    return result == 1U;
}
#undef PROVIDER
#else
int witness_locks_qualified_thread_provider(int joining) { (void)joining; return 0; }
int witness_locks_qualified_barrier_profile(void) { return 0; }
static int compiled_pthread_profile(void) { return 0; }
static int qualified_trylock(void) { return 0; }
static int rust_custody_provider(void) { return 0; }
#endif

int witness_mutex_trylock(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
#ifdef WL_LINK_WRAP_PTHREAD
    return qualified_trylock() ? mutex_acquire(mutex, site, "pthread-default", 1, 0, 1) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
#else
    return qualified_trylock() ? mutex_acquire(mutex, site, "pthread-unknown", 0, 0, 0) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
#endif
}

int witness_mutex_trylock_default(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
#ifdef WL_LINK_WRAP_PTHREAD
    return qualified_trylock() ? mutex_acquire(mutex, site, "pthread-default", 1, 0, 1) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
#else
    lose_mutex_coverage(mutex, site);
    return qualified_trylock() ? mutex_acquire(mutex, site, "pthread-unknown", 0, 0, 0) : WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
#endif
}

int __witnesslane_compiled_pthread_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
    return compiled_pthread_profile() ? witness_mutex_init(mutex, attr, site) : WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
}

int __witnesslane_compiled_pthread_mutex_init_rust_custody(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
    return rust_custody_provider() ? witness_mutex_init(mutex, attr, site) : WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
}

int __witnesslane_compiled_pthread_mutex_init_closed(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
    if (!compiled_pthread_profile()) lose_mutex_coverage(mutex, site);
    return witness_mutex_init(mutex, attr, site);
}

int __witnesslane_compiled_pthread_mutex_lock(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_LOCK(mutex);
    return compiled_pthread_profile() ? witness_mutex_lock(mutex, site) : WL_REAL_PTHREAD_MUTEX_LOCK(mutex);
}

int __witnesslane_compiled_pthread_mutex_lock_closed(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_LOCK(mutex);
    return compiled_pthread_profile() ? mutex_acquire(mutex, site, "pthread-default", 1, 1, 1) : witness_mutex_lock_default(mutex, site);
}

int __witnesslane_compiled_pthread_mutex_lock_closed_dynamic(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_LOCK(mutex);
    return compiled_pthread_profile() ? mutex_acquire(mutex, site, "pthread-unknown", 0, 1, 1) : witness_mutex_lock(mutex, site);
}

int __witnesslane_compiled_pthread_mutex_trylock(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
    return witness_mutex_trylock(mutex, site);
}

int __witnesslane_compiled_pthread_mutex_trylock_closed(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
    return qualified_trylock() ? mutex_acquire(mutex, site, "pthread-default", 1, 0, 1) : witness_mutex_trylock_default(mutex, site);
}

int __witnesslane_compiled_pthread_mutex_trylock_closed_dynamic(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
    return qualified_trylock() ? mutex_acquire(mutex, site, "pthread-unknown", 0, 0, 1) : witness_mutex_trylock(mutex, site);
}

int __witnesslane_compiled_pthread_mutex_unlock(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
    return compiled_pthread_profile() ? witness_mutex_unlock(mutex, site) : WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
}

int __witnesslane_compiled_pthread_mutex_unlock_closed(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
    return compiled_pthread_profile() ? mutex_unlock(mutex, site, "pthread-default", 1, qualified_trylock()) :
        witness_mutex_unlock_default(mutex, site);
}

int __witnesslane_compiled_pthread_mutex_unlock_closed_dynamic(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
    return compiled_pthread_profile() ? mutex_unlock(mutex, site, "pthread-unknown", 0, qualified_trylock()) :
        witness_mutex_unlock(mutex, site);
}

int __witnesslane_compiled_pthread_mutex_destroy(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
#ifdef WL_LINK_WRAP_PTHREAD
    return compiled_pthread_profile() ? mutex_destroy(mutex, site, 1) : WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
#else
    return compiled_pthread_profile() ? witness_mutex_destroy(mutex, site) : WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
#endif
}

int __witnesslane_compiled_pthread_mutex_destroy_closed(pthread_mutex_t *mutex, const char *site) {
    if (!witness_recording_allowed()) return WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
    return compiled_pthread_profile() ? mutex_destroy(mutex, site, 1) : WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
}

#if defined(WL_LINK_WRAP_PTHREAD) || defined(__CPPCHECK__)
static _Thread_local int wl_mutex_wrap_depth;

int __wrap_pthread_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr) {
    if (wl_mutex_wrap_depth || !witness_recording_allowed() || !compiled_pthread_profile()) {
        return WL_REAL_PTHREAD_MUTEX_INIT(mutex, attr);
    }
    wl_mutex_wrap_depth++;
    int res = witness_mutex_init(mutex, attr, "wl-wrap-mutex-init");
    wl_mutex_wrap_depth--;
    return res;
}

int __wrap_pthread_mutex_lock(pthread_mutex_t *mutex) {
    if (wl_mutex_wrap_depth || !witness_recording_allowed() || !compiled_pthread_profile()) {
        return WL_REAL_PTHREAD_MUTEX_LOCK(mutex);
    }
    wl_mutex_wrap_depth++;
    int res = mutex_acquire(mutex, "wl-wrap-mutex-lock", "pthread-default", 1, 1, 1);
    wl_mutex_wrap_depth--;
    return res;
}

int __wrap_pthread_mutex_trylock(pthread_mutex_t *mutex) {
    if (wl_mutex_wrap_depth || !witness_recording_allowed() || !qualified_trylock()) {
        return WL_REAL_PTHREAD_MUTEX_TRYLOCK(mutex);
    }
    wl_mutex_wrap_depth++;
    int res = mutex_acquire(mutex, "wl-wrap-mutex-trylock", "pthread-default", 1, 0, 1);
    wl_mutex_wrap_depth--;
    return res;
}

int __wrap_pthread_mutex_unlock(pthread_mutex_t *mutex) {
    if (wl_mutex_wrap_depth || !witness_recording_allowed() || !compiled_pthread_profile()) {
        return WL_REAL_PTHREAD_MUTEX_UNLOCK(mutex);
    }
    wl_mutex_wrap_depth++;
    int res = mutex_unlock(mutex, "wl-wrap-mutex-unlock", "pthread-default", 1, qualified_trylock());
    wl_mutex_wrap_depth--;
    return res;
}

int __wrap_pthread_mutex_destroy(pthread_mutex_t *mutex) {
    if (wl_mutex_wrap_depth || !witness_recording_allowed() || !compiled_pthread_profile()) {
        return WL_REAL_PTHREAD_MUTEX_DESTROY(mutex);
    }
    wl_mutex_wrap_depth++;
    int res = mutex_destroy(mutex, "wl-wrap-mutex-destroy", 1);
    wl_mutex_wrap_depth--;
    return res;
}
#endif

#ifdef WL_LINK_WRAP_PTHREAD
enum wait_call { WAIT, TIMED_WAIT, CLOCK_WAIT };

// Check each wait provider independently since a replacement may keep the mutex
static int qualified_wait(enum wait_call call) {
    static _Atomic unsigned checked[3];
    unsigned result = atomic_load_explicit(&checked[call], memory_order_relaxed);
    if (!result) {
        const void *libc = witness_glibc_provider();
#define PROVIDER(symbol) witness_function_provider(&(__typeof__(symbol) *){symbol}, sizeof(&(symbol)))
        const void *provider = call == WAIT ? PROVIDER(__real_pthread_cond_wait) :
            call == TIMED_WAIT ? PROVIDER(__real_pthread_cond_timedwait) : PROVIDER(__real_pthread_cond_clockwait);
#undef PROVIDER
        result = libc && provider == libc && compiled_pthread_profile() ? 1U : 2U;
        atomic_store_explicit(&checked[call], result, memory_order_relaxed);
    }
    return result == 1U;
}

struct wait_handoff {
    struct lock_entry *entry;
    uint64_t token;
};

static struct wait_handoff begin_wait(enum wait_call call, const pthread_mutex_t *mutex,
                                      clockid_t clock, const struct timespec *deadline) {
    const char *site = "wl-wrap-mutex-unlock";
    // Pin the existing generation without creating ownership for an unseen lock
    struct lock_entry *entry = peek_lock(mutex, sizeof(*mutex), site, 0);
    if (!entry) return (struct wait_handoff){0};
    if (!qualified_wait(call)) goto unsupported;

    // glibc rejects these arguments before touching the mutex. Leave the
    // held stack and sequence intact and let libc return the actual error
    if ((call == CLOCK_WAIT && clock != CLOCK_REALTIME && clock != CLOCK_MONOTONIC) ||
        (deadline && (deadline->tv_nsec < 0 || deadline->tv_nsec >= 1000000000L))) {
        release_lock_entry(entry);
        return (struct wait_handoff){0};
    }

    witness_locks_flush_held();
    int tracked = atomic_load_explicit(&entry->handoff_supported, memory_order_relaxed);
    if (!entry->is_private_special &&
        (!tracked || atomic_load_explicit(&entry->handoff_owner, memory_order_relaxed) != witness_thread_id())) goto unsupported;
    int emitted;
    if (!held_lock_pop(mutex, entry->id, &emitted) || !emitted) goto unsupported;

    uint64_t token = 0;
    if (tracked) {
        token = begin_handoff(entry, site);
        if (!token) goto unsupported;
    } else {
        // Error-checking and recursive mutexes carry depth but no ordering tokens
        witness_lock_release(entry->id, mutex, entry->size, site);
    }
    atomic_store_explicit(&entry->handoff_owner, 0, memory_order_relaxed);
    return (struct wait_handoff){entry, token};

unsupported:
    invalidate_handoff(entry, site);
    release_lock_entry(entry);
    return (struct wait_handoff){0};
}

static void wait_reacquired(void *argument) {
    struct wait_handoff *wait = argument;
    struct lock_entry *entry = wait->entry;
    if (!entry) return;
    int saved_errno = errno;
    wl_mutex_wrap_depth++;
    if (wait->token) finish_handoff(entry, "wl-wrap-mutex-unlock", wait->token, 0);
    else witness_lock_released(entry->id, entry->address, entry->size, "wl-wrap-mutex-unlock");
    // Report the request only on return so a sleeping waiter cannot form a
    // spurious cycle. The current predecessor includes all intervening owners
    record("lock-request", "wl-wrap-mutex-lock", entry->id, entry->address, entry->size, 0, NULL);
    mutex_acquired(entry, "wl-wrap-mutex-lock");
    release_lock_entry(entry);
    wl_mutex_wrap_depth--;
    errno = saved_errno;
}

static int condition_wait(enum wait_call call, pthread_cond_t *cond, pthread_mutex_t *mutex,
                          clockid_t clock, const struct timespec *deadline) {
    struct wait_handoff wait = {0};
    int saved_errno = errno;
    if (!wl_mutex_wrap_depth && witness_recording_allowed()) {
        wl_mutex_wrap_depth++;
        wait = begin_wait(call, mutex, clock, deadline);
        wl_mutex_wrap_depth--;
    }
    errno = saved_errno;
    int result;
    // libc reacquires the mutex before deferred cancellation runs user cleanup
    pthread_cleanup_push(wait_reacquired, &wait);
    if (call == WAIT) result = __real_pthread_cond_wait(cond, mutex);
    else if (call == TIMED_WAIT) result = __real_pthread_cond_timedwait(cond, mutex, deadline);
    else result = __real_pthread_cond_clockwait(cond, mutex, clock, deadline);
    pthread_cleanup_pop(0);
    if (result == 0 || result == ETIMEDOUT) wait_reacquired(&wait);
    else if (wait.entry) {
        // Other failures do not prove a release or a subsequent acquisition
        wl_mutex_wrap_depth++;
        invalidate_handoff(wait.entry, "wl-wrap-mutex-unlock");
        release_lock_entry(wait.entry);
        wl_mutex_wrap_depth--;
    }
    errno = saved_errno;
    return result;
}

int __wrap_pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *mutex) {
    return condition_wait(WAIT, cond, mutex, 0, NULL);
}

int __wrap_pthread_cond_timedwait(pthread_cond_t *cond, pthread_mutex_t *mutex, const struct timespec *deadline) {
    return condition_wait(TIMED_WAIT, cond, mutex, 0, deadline);
}

int __wrap_pthread_cond_clockwait(pthread_cond_t *cond, pthread_mutex_t *mutex, clockid_t clock,
                                  const struct timespec *deadline) {
    return condition_wait(CLOCK_WAIT, cond, mutex, clock, deadline);
}
#endif
