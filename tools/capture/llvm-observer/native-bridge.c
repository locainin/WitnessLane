#define _GNU_SOURCE
#include "witness.h"

#include <errno.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdint.h>
#include <signal.h>
#include <stdlib.h>
#include <unistd.h>

#if defined(__GLIBC__)
extern void *__libc_malloc(size_t);
extern void *__libc_calloc(size_t, size_t);
extern void *__libc_realloc(void *, size_t);
extern void __libc_free(void *);
#endif

// Prototypes for compiler-inserted observer bridge entrypoints
uint32_t __wl_heap_transfer_same(uint64_t actual, uint64_t canonical);
void __wl_heap_transfer_unavailable(void);
uint64_t __wl_heap_thread_available(uint64_t allocation);
uint64_t __wl_heap_thread_borrow_origin(uint64_t *allocation_thread);
uint64_t __wl_heap_thread_free_attempt(uint32_t id, uint64_t address, uint32_t language);
void __wl_heap_thread_access(uint32_t id, uint64_t address, uint32_t width, uint32_t mode,
                             uint32_t atomic, uint32_t language);
uint64_t __wl_heap_allocate(uint32_t id, uint64_t address, uint64_t size, uint32_t zeroed, uint32_t language);
uint64_t __wl_heap_free_attempt(uint32_t id, uint64_t address, uint64_t allocation_sequence, uint32_t language);
uint64_t __wl_heap_non_heap_free_attempt(uint32_t id, uint64_t address, uint32_t provenance, uint32_t language);
uint64_t __wl_heap_transfer_free_attempt(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                                         uint64_t allocation_thread, uint32_t language);
void __wl_heap_free_complete(uint32_t id, uint64_t attempt_sequence, uint32_t language);
uint64_t __wl_heap_realloc_attempt(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                                   uint64_t size, uint32_t language);
uint64_t __wl_heap_realloc_result(uint32_t free_id, uint32_t alloc_id, uint64_t attempt_sequence,
                                  uint64_t old_address, uint64_t old_base, uint64_t old_sequence, uint64_t address,
                                  uint64_t size, uint32_t language);
uint64_t __wl_rust_alloc_enter(uint32_t alloc_id, uint32_t free_id);
void __wl_rust_alloc_leave(uint64_t previous);
void __wl_rust_heap_allocate(uint64_t address, uint64_t size, uint64_t alignment);
uint64_t __wl_rust_heap_free_attempt(uint64_t address, uint64_t size, uint64_t alignment);
void __wl_rust_heap_free_complete(uint64_t attempt_sequence);
uint64_t __wl_rust_heap_realloc_attempt(uint64_t address, uint64_t old_size, uint64_t alignment);
void __wl_rust_heap_realloc_result(uint64_t attempt_sequence, uint64_t new_address, uint64_t new_size, uint64_t alignment);
void __wl_heap_access(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                      uint32_t width, uint32_t mode, uint32_t atomic, uint32_t language);
void __wl_heap_transfer_access(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                               uint64_t allocation_thread, uint32_t width, uint32_t mode, uint32_t atomic, uint32_t language);
void __wl_record_memory(uint32_t kind, uint32_t id, uint32_t width, uint64_t value, uint64_t address);
void __wl_record_compare_exchange(uint32_t id, uint32_t width, uint64_t expected,
                                  uint64_t desired, uint64_t observed, uint64_t address,
                                  uint32_t success, uint32_t success_order, uint32_t failure_order, uint32_t weak);
void __wl_record_atomic_rmw(uint32_t id, uint32_t width, uint32_t operation,
                            uint64_t operand, uint64_t observed, uint64_t result,
                            uint64_t address, uint32_t order);
void __wl_record_comparison(uint32_t id, uint32_t width, uint32_t predicate,
                            uint64_t left, uint64_t right, uint32_t result);
void __wl_record_callsite(uint32_t id);
void __wl_record_module_load(uint32_t id, uint32_t phase, uint64_t value);
void __wl_record_indirect_call(uint32_t id, uint64_t target);

// Resolve the allocator pair without calling it or allocating probe state
static int c_allocator_qualified(int zeroed) {
#if defined(__GLIBC__)
    void *(*volatile actual_malloc)(size_t) = malloc;
    void *(*volatile native_malloc)(size_t) = __libc_malloc;
    void *(*volatile actual_calloc)(size_t, size_t) = calloc;
    void *(*volatile native_calloc)(size_t, size_t) = __libc_calloc;
    void (*volatile actual_free)(void *) = free;
    void (*volatile native_free)(void *) = __libc_free;
    return actual_malloc == native_malloc && actual_free == native_free && (!zeroed || actual_calloc == native_calloc);
#else
    (void)zeroed;
    return 0;
#endif
}

static int c_reallocator_qualified(void) {
#if defined(__GLIBC__)
    void *(*volatile actual_realloc)(void *, size_t) = realloc;
    void *(*volatile native_realloc)(void *, size_t) = __libc_realloc;
    return c_allocator_qualified(0) && actual_realloc == native_realloc;
#else
    return 0;
#endif
}

// Build ASCII site identifiers on the stack without snprintf or errno side effects
static int format_site(char *out, size_t capacity, char lang, const char *p1, const char *p2, const char *p3, uint32_t id) {
    size_t len = 0;
    if (capacity < 4) return 0;
    out[len++] = 'g';
    out[len++] = '-';
    out[len++] = lang;
    out[len++] = '-';
    const char *parts[3] = { p1, p2, p3 };
    for (unsigned index = 0; index < 3; ++index) {
        const char *text = parts[index];
        if (!text) continue;
        while (*text != '\0') {
            if (len + 1 >= capacity) return 0;
            out[len++] = *text++;
        }
    }
    if (len + 1 >= capacity) return 0;
    out[len++] = '-';
    char digits[16];
    size_t count = 0;
    do {
        digits[count++] = (char)('0' + (id % 10U));
        id /= 10U;
    } while (id != 0U);
    if (len + count >= capacity) return 0;
    while (count > 0) out[len++] = digits[--count];
    out[len] = '\0';
    return 1;
}

static int heap_site(char *site, size_t capacity, const char *operation, uint32_t id, uint32_t language) {
    if (language > 1) return 0;
    return format_site(site, capacity, language ? 'r' : 'c', "heap-", operation, NULL, id);
}

static const char *width_suffix(uint32_t width) {
    return width == 1 ? "1" : width == 2 ? "2" : width == 8 ? "8" : "";
}

// A mismatched final target makes later generations unavailable on this thread
static _Thread_local volatile sig_atomic_t transfer_lost;

// Fixed-capacity table tracks currently live qualified allocations for cross-allocator detection
#define LIVE_ALLOC_CAPACITY 4096U
struct live_alloc_entry {
    uint64_t address;
    uint64_t thread;
    uint64_t sequence;
    enum witness_heap_allocator domain;
    uint8_t state;
};
static struct live_alloc_entry live_allocs[LIVE_ALLOC_CAPACITY];
static atomic_flag live_alloc_lock = ATOMIC_FLAG_INIT;
static _Thread_local uint64_t rust_alloc_sites;

static size_t live_alloc_slot(uint64_t address) {
    return (size_t)((address * UINT64_C(11400714819323198485)) >> 52) & (LIVE_ALLOC_CAPACITY - 1U);
}

static void live_alloc_acquire(void) {
    while (atomic_flag_test_and_set_explicit(&live_alloc_lock, memory_order_acquire)) {}
}

static void live_alloc_release(void) {
    atomic_flag_clear_explicit(&live_alloc_lock, memory_order_release);
}

static void live_alloc_clear(uint64_t address) {
    if (!address) return;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if (entry->address == address) {
            entry->address = 0;
            entry->thread = 0;
            entry->sequence = 0;
            entry->domain = WITNESS_HEAP_ALLOCATOR_NONE;
            entry->state = 2U;
        }
    }
    live_alloc_release();
}

static void live_alloc_insert(uint64_t address, uint64_t thread, uint64_t sequence, enum witness_heap_allocator domain) {
    if (!address || !sequence || domain == WITNESS_HEAP_ALLOCATOR_NONE) return;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    size_t tombstone = LIVE_ALLOC_CAPACITY;
    size_t empty = LIVE_ALLOC_CAPACITY;
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) {
            empty = index;
            break;
        }
        if (entry->address == address) {
            *entry = (struct live_alloc_entry){ address, thread, sequence, domain, 1U };
            live_alloc_release();
            return;
        }
        if (entry->state == 2U && tombstone == LIVE_ALLOC_CAPACITY) tombstone = index;
    }
    size_t target = tombstone < LIVE_ALLOC_CAPACITY ? tombstone : empty;
    if (target < LIVE_ALLOC_CAPACITY) {
        live_allocs[target] = (struct live_alloc_entry){ address, thread, sequence, domain, 1U };
    }
    live_alloc_release();
}

static int live_alloc_take_inner(uint64_t address, int allow_freed, uint64_t *thread_out, uint64_t *sequence_out,
                                 enum witness_heap_allocator *domain_out) {
    if (!address) return 0;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if ((entry->state == 1U || (allow_freed && entry->state == 2U)) && entry->address == address) {
            if (thread_out) *thread_out = entry->thread;
            if (sequence_out) *sequence_out = entry->sequence;
            if (domain_out) *domain_out = entry->domain;
            entry->state = 2U;
            live_alloc_release();
            return 1;
        }
    }
    live_alloc_release();
    return 0;
}

static int live_alloc_take(uint64_t address, uint64_t *thread_out, uint64_t *sequence_out,
                           enum witness_heap_allocator *domain_out) {
    return live_alloc_take_inner(address, 0, thread_out, sequence_out, domain_out);
}

static int valid_rust_layout(uint64_t size, uint64_t alignment) {
    if (alignment == 0U || (alignment & (alignment - 1U)) != 0U) return 0;
    uint64_t limit = (uint64_t)INT64_MAX;
    if (size > limit || alignment > limit) return 0;
    return size <= limit - (alignment - 1U) && ((size + (alignment - 1U)) / alignment) <= (limit / alignment);
}

static int heap_token_available(uint64_t allocation) {
    return allocation && !transfer_lost;
}

uint32_t __wl_heap_transfer_same(uint64_t actual, uint64_t canonical) {
#if defined(__GLIBC__) && defined(__x86_64__)
    if (!actual || actual != canonical) return 0;
    int saved_errno = errno;
    ssize_t (*writer)(int, const void *, size_t) = write;
    long (*system_call)(long, ...) = syscall;
    const void *libc = witness_glibc_provider();
    const void *owner = witness_function_provider(&writer, sizeof(writer));
    const void *system_owner = witness_function_provider(&system_call, sizeof(system_call));
    errno = saved_errno;
    // Pointer observations must flow through the expected recorder transport
    return libc && owner == libc && system_owner == libc;
#else
    (void)actual;
    (void)canonical;
    return 0;
#endif
}

void __wl_heap_transfer_unavailable(void) {
    transfer_lost = 1;
}

uint64_t __wl_heap_thread_available(uint64_t allocation) {
    return heap_token_available(allocation) ? allocation : 0;
}

uint64_t __wl_heap_thread_borrow_origin(uint64_t *allocation_thread) {
    int saved_errno = errno;
    uint64_t allocation = witness_heap_thread_origin(allocation_thread);
    if (!heap_token_available(allocation)) allocation = *allocation_thread = 0;
    errno = saved_errno;
    return allocation;
}

static void heap_foreign_access(uint32_t id, uint64_t address, uint64_t allocation, uint64_t allocation_thread,
                                uint32_t width, uint32_t mode, uint32_t atomic, uint32_t language) {
    char site[64];
    if (!heap_site(site, sizeof(site), "access", id, language)) {
        witness_record_dropped();
    } else if (address && allocation_thread && heap_token_available(allocation)) {
        witness_heap_foreign_access(site, address, allocation, allocation_thread, width, mode, (int)atomic);
    } else {
        // An executed probe remains useful when its allocation origin is unknown
        witness_heap_access(site, address, 0, width, mode, (int)atomic);
    }
}

uint64_t __wl_heap_thread_free_attempt(uint32_t id, uint64_t address, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    uint64_t allocation_thread = 0;
    uint64_t allocation = witness_heap_thread_origin(&allocation_thread);
    int qualified = c_allocator_qualified(0);
    if (!qualified || !address || !heap_token_available(allocation)) allocation = allocation_thread = 0;
    uint64_t live_thread = 0;
    uint64_t live_sequence = 0;
    enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
    int live_found = live_alloc_take_inner(address, 1, &live_thread, &live_sequence, &live_domain);
    // Only bind across allocator domains so escaped C-to-C pointers remain conservative
    if (!allocation && qualified && live_found && live_domain == WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL) {
        uint64_t self = witness_thread_id();
        allocation = live_sequence;
        allocation_thread = live_thread == self ? 0 : live_thread;
    }
    uint64_t sequence = 0;
    char site[64];
    if (heap_site(site, sizeof(site), "free", id, language)) {
        sequence = witness_heap_foreign_free_attempt(site, address, allocation, allocation_thread, qualified);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

void __wl_heap_thread_access(uint32_t id, uint64_t address, uint32_t width, uint32_t mode,
                             uint32_t atomic, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    uint64_t allocation_thread = 0;
    uint64_t allocation = witness_heap_thread_origin(&allocation_thread);
    heap_foreign_access(id, address, allocation, allocation_thread, width, mode, atomic, language);
    witness_probe_leave();
    errno = saved_errno;
}

uint64_t __wl_heap_allocate(uint32_t id, uint64_t address, uint64_t size, uint32_t zeroed, uint32_t language) {
    if (address) live_alloc_clear(address);
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    // Bit 2 marks a failed alignment while the lower bits select the allocator
    int aligned = (zeroed & 4U) == 0;
    zeroed &= ~4U;
    if (zeroed > 1) {
        // An unrepresentable successful request has no valid recorded byte count
        if (address) witness_record_dropped();
        witness_probe_leave();
        errno = saved_errno;
        return 0;
    }
    char site[64];
    uint64_t sequence = 0;
    if (heap_site(site, sizeof(site), "alloc", id, language)) {
        int qualified = aligned && c_allocator_qualified((int)zeroed);
        sequence = witness_heap_allocate(site, address, size, qualified);
        if (qualified && address && size && sequence && !transfer_lost) {
            live_alloc_insert(address, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
        }
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return transfer_lost ? 0 : sequence;
}

uint64_t __wl_heap_free_attempt(uint32_t id, uint64_t address, uint64_t allocation_sequence, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    char site[64];
    uint64_t sequence = 0;
    if (heap_site(site, sizeof(site), "free", id, language)) {
        int qualified = c_allocator_qualified(0);
        uint64_t live_thread = 0;
        uint64_t live_sequence = 0;
        enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
        int live_found = live_alloc_take_inner(address, 1, &live_thread, &live_sequence, &live_domain);
        uint64_t resolved = qualified && address && heap_token_available(allocation_sequence) ? allocation_sequence : 0;
        uint64_t resolved_thread = 0;
        if (!resolved && qualified && live_found && live_domain == WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL) {
            uint64_t self = witness_thread_id();
            resolved = live_sequence;
            resolved_thread = live_thread == self ? 0 : live_thread;
        }
        sequence = witness_heap_free_attempt_layout(site, address, resolved, resolved_thread, 0, 0,
            qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE, 0, WITNESS_FREE_ATTEMPT);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

uint64_t __wl_heap_non_heap_free_attempt(uint32_t id, uint64_t address, uint32_t provenance, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    char site[64];
    uint64_t sequence = 0;
    if (heap_site(site, sizeof(site), "free", id, language)) {
        int qualified = c_allocator_qualified(0);
        sequence = witness_heap_non_heap_free_attempt(site, address, address && provenance <= 2 ? provenance : 0, qualified);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

uint64_t __wl_heap_transfer_free_attempt(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                                         uint64_t allocation_thread, uint32_t language) {
    if (!allocation_sequence || !allocation_thread) {
        return __wl_heap_free_attempt(id, address, allocation_sequence, language);
    }
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    char site[64];
    uint64_t sequence = 0;
    if (heap_site(site, sizeof(site), "free", id, language)) {
        int qualified = c_allocator_qualified(0);
        uint64_t self = witness_thread_id();
        uint64_t resolved_thread = allocation_thread == self ? 0 : allocation_thread;
        sequence = witness_heap_foreign_free_attempt(site, address, qualified && address ? allocation_sequence : 0,
            qualified && address ? resolved_thread : 0, qualified);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

void __wl_heap_free_complete(uint32_t id, uint64_t attempt_sequence, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    if (!attempt_sequence) { witness_probe_leave(); errno = saved_errno; return; }
    char site[64];
    if (heap_site(site, sizeof(site), "free", id, language)) witness_heap_free_complete(site, attempt_sequence, WITNESS_RELEASE_OBSERVED);
    else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

uint64_t __wl_heap_realloc_attempt(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                                   uint64_t size, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    if (!heap_token_available(allocation_sequence)) allocation_sequence = 0;
    unsigned reason = !size ? 1 : address && !allocation_sequence ? 2 : !c_reallocator_qualified() ? 3 : 0;
    int qualified = reason == 0;
    uint64_t sequence = 0;
    char site[64];
    if (heap_site(site, sizeof(site), "free", id, language)) {
        sequence = witness_heap_free_attempt(site, address, qualified && address ? allocation_sequence : 0,
            qualified, reason, WITNESS_REALLOC_ATTEMPT);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return qualified ? sequence : 0;
}

uint64_t __wl_heap_realloc_result(uint32_t free_id, uint32_t alloc_id, uint64_t attempt_sequence,
                                  uint64_t old_address, uint64_t old_base, uint64_t old_sequence, uint64_t address,
                                  uint64_t size, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    int qualified = size && attempt_sequence &&
        (!old_address || (old_sequence && old_address == old_base)) && c_reallocator_qualified();
    uint64_t sequence = 0;
    char site[64];
    if (attempt_sequence && qualified) {
        if (heap_site(site, sizeof(site), "free", free_id, language))
            witness_heap_free_complete(site, attempt_sequence,
                old_address && address ? WITNESS_REALLOC_RELEASED : WITNESS_REALLOC_RETAINED);
        else witness_record_dropped();
        if (old_address && address) (void)live_alloc_take(old_address, NULL, NULL, NULL);
    }
    if (address) {
        live_alloc_clear(address);
        if (heap_site(site, sizeof(site), "alloc", alloc_id, language)) {
            sequence = witness_heap_allocate(site, address, size, qualified);
            if (qualified && size && sequence && !transfer_lost) {
                live_alloc_insert(address, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
            }
        } else witness_record_dropped();
    }
    witness_probe_leave();
    errno = saved_errno;
    return transfer_lost ? 0 : sequence;
}

uint64_t __wl_rust_alloc_enter(uint32_t alloc_id, uint32_t free_id) {
    uint64_t previous = rust_alloc_sites;
    rust_alloc_sites = ((uint64_t)alloc_id << 32) | (uint64_t)free_id;
    return previous;
}

void __wl_rust_alloc_leave(uint64_t previous) {
    rust_alloc_sites = previous;
}

void __wl_rust_heap_allocate(uint64_t address, uint64_t size, uint64_t alignment) {
    if (address) live_alloc_clear(address);
    uint32_t id = (uint32_t)(rust_alloc_sites >> 32);
    if (!id || !address || !size || !valid_rust_layout(size, alignment)) return;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    if (heap_site(site, sizeof(site), "alloc", id, 1)) {
        uint64_t sequence = witness_heap_allocate_layout(site, address, size, alignment, WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
        if (sequence && !transfer_lost) {
            live_alloc_insert(address, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
        }
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

uint64_t __wl_rust_heap_free_attempt(uint64_t address, uint64_t size, uint64_t alignment) {
    uint32_t id = (uint32_t)(rust_alloc_sites & 0xffffffffU);
    uint64_t live_thread = 0;
    uint64_t live_sequence = 0;
    enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
    int live_found = live_alloc_take_inner(address, 1, &live_thread, &live_sequence, &live_domain);
    if (!id || !address || !valid_rust_layout(size, alignment)) return 0;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    uint64_t self = witness_thread_id();
    uint64_t resolved = live_found ? live_sequence : 0;
    uint64_t resolved_thread = live_found && live_thread != self ? live_thread : 0;
    uint64_t sequence = 0;
    char site[64];
    if (heap_site(site, sizeof(site), "free", id, 1)) {
        sequence = witness_heap_free_attempt_layout(site, address, resolved, resolved_thread, size, alignment,
            WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL, 0, WITNESS_FREE_ATTEMPT);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

void __wl_rust_heap_free_complete(uint64_t attempt_sequence) {
    uint32_t id = (uint32_t)(rust_alloc_sites & 0xffffffffU);
    if (!id || !attempt_sequence) return;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    if (heap_site(site, sizeof(site), "free", id, 1)) {
        witness_heap_free_complete(site, attempt_sequence, WITNESS_RELEASE_OBSERVED);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

uint64_t __wl_rust_heap_realloc_attempt(uint64_t address, uint64_t old_size, uint64_t alignment) {
    return __wl_rust_heap_free_attempt(address, old_size, alignment);
}

void __wl_rust_heap_realloc_result(uint64_t attempt_sequence, uint64_t new_address, uint64_t new_size, uint64_t alignment) {
    if (!new_address) return;
    __wl_rust_heap_free_complete(attempt_sequence);
    __wl_rust_heap_allocate(new_address, new_size, alignment);
}

void __wl_heap_access(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                      uint32_t width, uint32_t mode, uint32_t atomic, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    if (heap_site(site, sizeof(site), "access", id, language)) {
        witness_heap_access(site, address, address && heap_token_available(allocation_sequence) ? allocation_sequence : 0, width, mode, (int)atomic);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

void __wl_heap_transfer_access(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                               uint64_t allocation_thread, uint32_t width, uint32_t mode, uint32_t atomic, uint32_t language) {
    if (!allocation_sequence || !allocation_thread) {
        __wl_heap_access(id, address, allocation_sequence, width, mode, atomic, language);
        return;
    }
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    heap_foreign_access(id, address, allocation_sequence, allocation_thread, width, mode, atomic, language);
    witness_probe_leave();
    errno = saved_errno;
}

// Compiler probes use the recorder's thread-local sequence and lock order
void __wl_record_memory(uint32_t kind, uint32_t id, uint32_t width, uint64_t value, uint64_t address) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    const char *operation = kind == 4 ? "read" : "write";
    if (format_site(site, sizeof(site), lang, operation, "addr", width_suffix(width), id)) {
        witness_event(kind == 4 ? WITNESS_READ : WITNESS_WRITE, site, value, address);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

void __wl_record_compare_exchange(uint32_t id, uint32_t width, uint64_t expected,
                                  uint64_t desired, uint64_t observed, uint64_t address,
                                  uint32_t success, uint32_t success_order, uint32_t failure_order, uint32_t weak) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    if (format_site(site, sizeof(site), lang, "casaddr", width_suffix(width), NULL, id)) {
        witness_compare_exchange(site, observed, address, expected, desired, success, success_order, failure_order, weak);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

void __wl_record_atomic_rmw(uint32_t id, uint32_t width, uint32_t operation,
                            uint64_t operand, uint64_t observed, uint64_t result,
                            uint64_t address, uint32_t order) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    if (format_site(site, sizeof(site), lang, "rmwaddr", width_suffix(width), NULL, id)) {
        witness_atomic_rmw(site, observed, address, operand, result, operation, order);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

// Comparison operands and result come from the original scalar instruction
void __wl_record_comparison(uint32_t id, uint32_t width, uint32_t predicate,
                            uint64_t left, uint64_t right, uint32_t result) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    if (format_site(site, sizeof(site), lang, "comparison", NULL, NULL, id)) {
        witness_comparison(site, left, right, width, predicate, result);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

// A callsite identifies the instruction that begins an observed direct call
void __wl_record_callsite(uint32_t id) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    if (format_site(site, sizeof(site), lang, "callsite", NULL, NULL, id)) {
        witness_event(WITNESS_CALLSITE, site, 0, 0);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

// Record the attempt before loader constructors can run
void __wl_record_module_load(uint32_t id, uint32_t phase, uint64_t value) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    if (format_site(site, sizeof(site), lang, "module-load", NULL, NULL, id) && phase <= 1 && (phase == 0 || value <= 1)) {
        witness_event(WITNESS_CALLSITE, site, value, phase);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

// Preserve the invoked address without assigning it to a module
void __wl_record_indirect_call(uint32_t id, uint64_t target) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    if (format_site(site, sizeof(site), 'r', "indirect-call", NULL, NULL, id)) {
        witness_event(WITNESS_CALLSITE, site, target, 0);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}
