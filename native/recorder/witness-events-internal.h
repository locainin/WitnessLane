#ifndef WITNESS_EVENTS_INTERNAL_H
#define WITNESS_EVENTS_INTERNAL_H

#include "witness.h"
#include <stdatomic.h>

struct compare_exchange {
    uint64_t expected;
    uint64_t desired;
    unsigned success;
    unsigned success_order;
    unsigned failure_order;
    unsigned weak;
};

struct atomic_rmw {
    uint64_t operand;
    uint64_t result;
    unsigned operation;
    unsigned order;
};

struct barrier_observation {
    const void *address;
    unsigned participants;
    int status;
    uint64_t lifetime;
    uint64_t ordinal;
};

struct comparison_observation {
    uint64_t left;
    uint64_t right;
    unsigned width;
    unsigned predicate;
    unsigned result;
};

struct heap_observation {
    uint64_t address;
    uint64_t size;
    uint64_t layout_size;
    uint64_t layout_alignment;
    uint64_t allocation_sequence;
    uint64_t allocation_thread;
    uint64_t attempt_sequence;
    unsigned width;
    unsigned mode;
    int atomic;
    enum witness_heap_allocator allocator;
    enum witness_release_outcome release_outcome;
    unsigned realloc_reason;
    unsigned non_heap_provenance;
    enum witness_heap_attempt operation;
};

enum provenance_phase { PROVENANCE_STORAGE_BEGIN, PROVENANCE_STORAGE_END, PROVENANCE_ATTEMPT,
    PROVENANCE_EFFECT, PROVENANCE_COMPLETION, PROVENANCE_ERROR };
struct provenance_observation {
    enum provenance_phase phase;
    uint64_t address, size, attempt_sequence, bits;
    int has_bits;
    int64_t code;
    struct witness_provenance_reference storage;
    const struct witness_provenance_attempt *attempt;
};

// Lifecycle state stays with the thread that owns each recording
#define WITNESS_EVENTS_INTERNAL __attribute__((visibility("hidden")))
WITNESS_EVENTS_INTERNAL extern _Thread_local int witness_events_libc_thread_profile;
WITNESS_EVENTS_INTERNAL extern _Thread_local int witness_events_c_thread_custody_profile;
#if defined(__GLIBC__) && defined(__x86_64__)
WITNESS_EVENTS_INTERNAL extern _Thread_local char witness_events_libc_provider_build_id[];
#endif
WITNESS_EVENTS_INTERNAL extern _Thread_local uint64_t witness_events_sequence;
WITNESS_EVENTS_INTERNAL extern _Atomic uint64_t witness_events_dropped;
WITNESS_EVENTS_INTERNAL int witness_events_valid_site(const char *site);
WITNESS_EVENTS_INTERNAL uint64_t witness_events_next_observation_order(void);
WITNESS_EVENTS_INTERNAL uint64_t witness_events_record_inner(enum witness_kind kind, const char *site, uint64_t value, uint64_t extra,
    const struct compare_exchange *compare, const struct atomic_rmw *rmw,
    const struct barrier_observation *barrier, const struct comparison_observation *comparison,
    const struct heap_observation *heap, const struct provenance_observation *provenance);

#endif
