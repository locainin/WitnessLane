#ifndef WITNESS_RECORDER_H
#define WITNESS_RECORDER_H

#include <stddef.h>
#include <stdint.h>

// Kinds describe observations; they do not describe a complete memory history
enum witness_kind {
    WITNESS_THREAD_START = 1,
    WITNESS_THREAD_END,
    WITNESS_SCOPE_ENTER,
    WITNESS_SCOPE_EXIT,
    WITNESS_SCOPE_ABORT,
    WITNESS_READ,
    WITNESS_WRITE,
    WITNESS_BARRIER_ARRIVE,
    WITNESS_BARRIER_LEAVE,
    WITNESS_JOIN,
    WITNESS_CHECK,
    WITNESS_STATUS,
    WITNESS_POINTER_VALUE,
    WITNESS_COMPARE_EXCHANGE,
    WITNESS_ATOMIC_RMW,
    WITNESS_BARRIER_INIT,
    WITNESS_BARRIER_DESTROY,
    WITNESS_COMPARISON,
    WITNESS_CALLSITE,
    WITNESS_HEAP_ALLOCATE,
    WITNESS_HEAP_FREE_ATTEMPT,
    WITNESS_HEAP_FREE_COMPLETE,
    WITNESS_HEAP_ACCESS,
    WITNESS_PROVENANCE,
    WITNESS_ATOMIC_FENCE
};

// Sites are reviewed ASCII identifiers from the linked specimen
void witness_event(enum witness_kind kind, const char *site, uint64_t value, uint64_t extra);
void __wl_pthread_sync(const char *site, const void *address);
void witness_compare_exchange(const char *site, uint64_t observed, uint64_t address,
                              uint64_t expected, uint64_t desired, unsigned success,
                              unsigned success_order, unsigned failure_order, unsigned weak);
void witness_atomic_rmw(const char *site, uint64_t observed, uint64_t address,
                        uint64_t operand, uint64_t result, unsigned operation, unsigned order);
void witness_comparison(const char *site, uint64_t left, uint64_t right,
                        unsigned width, unsigned predicate, unsigned result);
// The returned sequence identifies an allocation only on the recording thread
enum witness_heap_allocator {
    WITNESS_HEAP_ALLOCATOR_NONE = 0,
    WITNESS_HEAP_ALLOCATOR_C_MALLOC = 1,
    WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL = 2
};
uint64_t witness_heap_allocate(const char *site, uint64_t address, uint64_t size, int qualified);
uint64_t witness_heap_allocate_layout(const char *site, uint64_t address, uint64_t size, uint64_t alignment,
                                      enum witness_heap_allocator allocator);
enum witness_heap_attempt { WITNESS_FREE_ATTEMPT, WITNESS_REALLOC_ATTEMPT };
uint64_t witness_heap_free_attempt(const char *site, uint64_t address, uint64_t allocation_sequence,
                                   int qualified, unsigned reason, enum witness_heap_attempt operation);
uint64_t witness_heap_foreign_free_attempt(const char *site, uint64_t address, uint64_t allocation_sequence,
                                           uint64_t allocation_thread, int qualified);
uint64_t witness_heap_non_heap_free_attempt(const char *site, uint64_t address, unsigned provenance, int qualified);
uint64_t witness_heap_free_attempt_layout(const char *site, uint64_t address, uint64_t allocation_sequence,
                                          uint64_t allocation_thread, uint64_t layout_size, uint64_t layout_alignment,
                                          enum witness_heap_allocator allocator, unsigned reason,
                                          enum witness_heap_attempt operation);
enum witness_release_outcome { WITNESS_RELEASE_OBSERVED, WITNESS_REALLOC_RELEASED, WITNESS_REALLOC_RETAINED };
void witness_heap_free_complete(const char *site, uint64_t attempt_sequence, enum witness_release_outcome outcome);
void witness_heap_access(const char *site, uint64_t address, uint64_t allocation_sequence,
                         unsigned width, unsigned mode, int atomic);
void witness_heap_foreign_access(const char *site, uint64_t address, uint64_t allocation_sequence,
                                 uint64_t allocation_thread, unsigned width, unsigned mode, int atomic);
uint64_t witness_heap_thread_origin(uint64_t *allocation_thread);
void witness_heap_thread_set_origin(uint64_t allocation_thread, uint64_t allocation_sequence);

// References name an event within the current run and process
struct witness_provenance_reference { uint64_t thread, sequence; };
struct witness_provenance_range {
    struct witness_provenance_reference storage;
    uint64_t address, offset, size;
};
enum witness_provenance_origin_kind { WITNESS_PROVENANCE_UNKNOWN, WITNESS_PROVENANCE_NULL,
    WITNESS_PROVENANCE_ALLOCATION, WITNESS_PROVENANCE_LOAD_ORIGIN };
enum witness_provenance_domain { WITNESS_PROVENANCE_C_MALLOC = 1, WITNESS_PROVENANCE_RUST_GLOBAL };
struct witness_provenance_origin {
    enum witness_provenance_origin_kind kind;
    enum witness_provenance_domain domain;
    struct witness_provenance_reference root;
    int64_t offset;
};
enum witness_provenance_operation { WITNESS_PROVENANCE_LOAD, WITNESS_PROVENANCE_STORE,
    WITNESS_PROVENANCE_COPY, WITNESS_PROVENANCE_CLOBBER };
enum witness_provenance_atomicity { WITNESS_PROVENANCE_NONATOMIC, WITNESS_PROVENANCE_ATOMIC,
    WITNESS_PROVENANCE_ATOMICITY_UNKNOWN };
struct witness_provenance_attempt {
    enum witness_provenance_operation operation;
    struct witness_provenance_range storage, source;
    struct witness_provenance_origin origin;
    enum witness_provenance_atomicity atomicity;
};
uint64_t witness_provenance_storage_begin(const char *site, uint64_t address, uint64_t size);
void witness_provenance_storage_end(const char *site, struct witness_provenance_reference storage);
uint64_t witness_provenance_attempt(const char *site, const struct witness_provenance_attempt *attempt);
void witness_provenance_effect(const char *site, uint64_t attempt_sequence, uint64_t bits, int has_bits);
void witness_provenance_complete(const char *site, uint64_t attempt_sequence);
void witness_provenance_error(const char *site, uint64_t attempt_sequence, int64_t code);

void witness_barrier(enum witness_kind kind, const char *site, const void *address,
                     unsigned participants, int status);
void witness_barrier_marked(enum witness_kind kind, const char *site, const void *address,
                            unsigned participants, int status, uint64_t lifetime, uint64_t ordinal);
uint64_t witness_thread_id(void);
// Recorder identity checks bypass application-defined libc wrappers
__attribute__((visibility("hidden"))) uint64_t witness_process_id(void);
__attribute__((visibility("hidden"))) int witness_recording_allowed(void);
// One counter orders this thread's recorder and lock-journal observations
uint64_t witness_observation_order(void);
// Open a native lifetime before taking observer locks
void witness_register_thread(const char *site);
int witness_thread_registered(void);
// Keep probe recursion separate from target thread registration
int witness_probe_enter(void);
void witness_probe_leave(void);
void witness_record_dropped(void);
// Report a fatal lock-recorder failure through the independent event stream
void witness_lock_recorder_failed(void);

// Check approved libc bindings before the root thread starts recording
void witness_qualify_thread_libc(void);
void witness_qualify_c_thread_libc(void);

// Return the loaded libc image and the image that owns a function pointer
const void *witness_glibc_provider(void);
const void *witness_function_provider(const void *representation, size_t size);

// Check the exact resolved symbol and loaded build before an attested libc call
int witness_glibc_function_matches(const void *function, const char *symbol, const char *expected_build_id);

#endif
