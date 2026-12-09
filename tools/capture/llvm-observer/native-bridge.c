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

// Prototypes for compiler-inserted observer bridge entrypoints
void __wl_heap_direct_enter(void);
void __wl_rust_alloc_guard_enter(void);
void __wl_rust_alloc_guard_leave(void);
int __wl_rust_quarantine_dealloc(uint64_t address, uint64_t size);
void __wl_record_memrange(uint32_t kind, uint32_t id, uint64_t address, uint64_t length);
#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
void *__wrap_malloc(size_t size);
void *__wrap_calloc(size_t count, size_t size);
void *__wrap_realloc(void *ptr, size_t size);
void __wrap_free(void *ptr);
#endif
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
void __wl_rust_untracked_alloc(uint64_t address);
void __wl_rust_untracked_dealloc(uint64_t address);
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
    void *(*volatile actual_malloc)(size_t) = WL_REAL_MALLOC;
    void *(*volatile native_malloc)(size_t) = __libc_malloc;
    void *(*volatile actual_calloc)(size_t, size_t) = WL_REAL_CALLOC;
    void *(*volatile native_calloc)(size_t, size_t) = __libc_calloc;
    void (*volatile actual_free)(void *) = WL_REAL_FREE;
    void (*volatile native_free)(void *) = __libc_free;
    return actual_malloc == native_malloc && actual_free == native_free && (!zeroed || actual_calloc == native_calloc);
#else
    (void)zeroed;
    return 0;
#endif
}

static int c_reallocator_qualified(void) {
#if defined(__GLIBC__)
    void *(*volatile actual_realloc)(void *, size_t) = WL_REAL_REALLOC;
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

// Runtime heap interval & generation shadow table with page bloom filter and bounded FIFO quarantine
#define LIVE_ALLOC_CAPACITY 16384U
#define HEAP_PAGE_BLOOM_SIZE 65536U
#define HEAP_QUARANTINE_LIMIT 2048U
#define HEAP_QUARANTINE_MAX_CHUNK (256U * 1024U)
#define HEAP_QUARANTINE_MAX_BYTES (4U * 1024U * 1024U)
#define HEAP_BLOOM_MAX_PAGES 64U

struct live_alloc_entry {
    uint64_t address;
    uint64_t size;
    uint64_t thread;
    uint64_t sequence;
    enum witness_heap_allocator domain;
    uint8_t state;
    uint8_t bloomed;
    uint8_t quarantined;
};
static struct live_alloc_entry live_allocs[LIVE_ALLOC_CAPACITY];
static uint32_t live_alloc_used;
static atomic_flag live_alloc_lock = ATOMIC_FLAG_INIT;
static _Atomic uint32_t freed_page_bloom[HEAP_PAGE_BLOOM_SIZE];
static _Atomic uint32_t freed_large_count;

#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
struct quarantine_slot {
    void *ptr;
    size_t size;
};
static struct quarantine_slot quarantine_ring[HEAP_QUARANTINE_LIMIT];
static uint32_t quarantine_head;
static uint32_t quarantine_count;
static size_t quarantine_bytes;
static _Thread_local int wl_in_malloc_wrap;
#endif

static _Thread_local uint64_t rust_alloc_sites;
static _Thread_local int wl_direct_c_heap;
static _Thread_local int wl_in_rust_alloc;
static _Thread_local uint64_t wl_last_heap_access_addr;
static _Thread_local uint64_t wl_realloc_resolved_addr;
static _Thread_local uint64_t wl_realloc_resolved_seq;

static size_t live_alloc_slot(uint64_t address) {
    return (size_t)((address * UINT64_C(11400714819323198485)) >> 50) & (LIVE_ALLOC_CAPACITY - 1U);
}

static void live_alloc_acquire(void) {
    while (atomic_flag_test_and_set_explicit(&live_alloc_lock, memory_order_acquire)) {
#if defined(__x86_64__)
        __builtin_ia32_pause();
#endif
    }
}

static void live_alloc_release(void) {
    atomic_flag_clear_explicit(&live_alloc_lock, memory_order_release);
}

static uint8_t bloom_add_locked(uint64_t base, uint64_t size) {
    if (!base || !size) return 0U;
    uint64_t first = base >> 12;
    uint64_t last = (base + size - 1U) >> 12;
    if (last < first || (last - first + 1U) > HEAP_BLOOM_MAX_PAGES) {
        atomic_fetch_add_explicit(&freed_large_count, 1U, memory_order_relaxed);
        return 2U;
    }
    for (uint64_t p = first; p <= last; ++p) {
        atomic_fetch_add_explicit(&freed_page_bloom[p & (HEAP_PAGE_BLOOM_SIZE - 1U)], 1U, memory_order_relaxed);
    }
    return 1U;
}

static void bloom_remove_locked(struct live_alloc_entry *entry) {
    if (entry->bloomed == 0U) return;
    if (entry->bloomed == 2U) {
        atomic_fetch_sub_explicit(&freed_large_count, 1U, memory_order_relaxed);
    } else if (entry->address && entry->size) {
        uint64_t first = entry->address >> 12;
        uint64_t last = (entry->address + entry->size - 1U) >> 12;
        for (uint64_t p = first; p <= last; ++p) {
            atomic_fetch_sub_explicit(&freed_page_bloom[p & (HEAP_PAGE_BLOOM_SIZE - 1U)], 1U, memory_order_relaxed);
        }
    }
    entry->bloomed = 0U;
}

static int page_may_have_freed(uint64_t addr, uint64_t width) {
    if (!addr || !width) return 0;
    if (atomic_load_explicit(&freed_large_count, memory_order_relaxed) != 0U) return 1;
    uint64_t first = addr >> 12;
    uint64_t last = (addr + width - 1U) >> 12;
    if (last < first || (last - first) > HEAP_BLOOM_MAX_PAGES) return 1;
    for (uint64_t p = first; p <= last; ++p) {
        if (atomic_load_explicit(&freed_page_bloom[p & (HEAP_PAGE_BLOOM_SIZE - 1U)], memory_order_relaxed) != 0U)
            return 1;
    }
    return 0;
}

static void entry_clear_locked(struct live_alloc_entry *entry) {
    bloom_remove_locked(entry);
    entry->address = 0;
    entry->size = 0;
    entry->thread = 0;
    entry->sequence = 0;
    entry->domain = WITNESS_HEAP_ALLOCATOR_NONE;
    entry->state = 2U;
    entry->quarantined = 0U;
}

static void live_alloc_clear_if_live(uint64_t address) {
    if (!address) return;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if (entry->state == 1U && entry->address == address) {
            entry_clear_locked(entry);
            break;
        }
    }
    live_alloc_release();
}

static void live_alloc_clear_range(uint64_t address, uint64_t size) {
    if (!address) return;
    uint64_t end = size > 0 ? (address <= UINT64_MAX - size ? address + size : UINT64_MAX) : address + 1U;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if (entry->address == address) {
            entry_clear_locked(entry);
            break;
        }
    }
    if (size > 0 && page_may_have_freed(address, size)) {
        for (size_t i = 0; i < LIVE_ALLOC_CAPACITY; ++i) {
            struct live_alloc_entry *entry = &live_allocs[i];
            if (entry->state != 2U || !entry->address || !entry->size) continue;
            uint64_t e_end = entry->address <= UINT64_MAX - entry->size ? entry->address + entry->size : UINT64_MAX;
            if (entry->address < end && address < e_end) {
                entry_clear_locked(entry);
            }
        }
    }
    live_alloc_release();
}

static void live_alloc_insert_sized(uint64_t address, uint64_t size, uint64_t thread, uint64_t sequence,
                                    enum witness_heap_allocator domain) {
    if (!address || !sequence || domain == WITNESS_HEAP_ALLOCATOR_NONE) return;
    live_alloc_clear_range(address, size);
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
            bloom_remove_locked(entry);
            *entry = (struct live_alloc_entry){ address, size, thread, sequence, domain, 1U, 0U, 0U };
            live_alloc_release();
            return;
        }
        if (entry->state == 2U && entry->address == 0U && tombstone == LIVE_ALLOC_CAPACITY) tombstone = index;
    }
    int evicted_live_tombstone = 0;
    if (tombstone >= LIVE_ALLOC_CAPACITY && empty >= LIVE_ALLOC_CAPACITY) {
        for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
            size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
            if (live_allocs[index].state == 2U) {
                if (live_allocs[index].address != 0U) evicted_live_tombstone = 1;
                bloom_remove_locked(&live_allocs[index]);
                tombstone = index;
                break;
            }
        }
    }
    size_t target = tombstone < LIVE_ALLOC_CAPACITY ? tombstone : empty;
    int overflowed = target >= LIVE_ALLOC_CAPACITY;
    if (!overflowed) {
        if (live_allocs[target].state == 0U) ++live_alloc_used;
        live_allocs[target] = (struct live_alloc_entry){ address, size, thread, sequence, domain, 1U, 0U, 0U };
    }
    live_alloc_release();
    if (overflowed || evicted_live_tombstone) witness_record_dropped();
}

static int live_alloc_take_inner(uint64_t address, int allow_freed, uint64_t *thread_out, uint64_t *sequence_out,
                                 enum witness_heap_allocator *domain_out, uint64_t *size_out, int *interior_out) {
    if (!address) return 0;
    if (interior_out) *interior_out = 0;
    if (size_out) *size_out = 0;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if ((entry->state == 1U || (allow_freed && entry->state == 2U)) && entry->address == address) {
            int was_live = (entry->state == 1U);
            if (thread_out) *thread_out = entry->thread;
            if (sequence_out) *sequence_out = entry->sequence;
            if (domain_out) *domain_out = entry->domain;
            if (size_out) *size_out = entry->size;
            entry->state = 2U;
            if (was_live && entry->size > 0 && entry->bloomed == 0U) {
                entry->bloomed = bloom_add_locked(entry->address, entry->size);
            }
            live_alloc_release();
            return was_live ? 1 : 2;
        }
    }
    if (live_alloc_used > 0) {
        for (size_t i = 0; i < LIVE_ALLOC_CAPACITY; ++i) {
            const struct live_alloc_entry *entry = &live_allocs[i];
            if (entry->state == 0U || !entry->address || !entry->size) continue;
            if (entry->state == 2U && !allow_freed) continue;
            uint64_t end = entry->address <= UINT64_MAX - entry->size ? entry->address + entry->size : UINT64_MAX;
            if (address > entry->address && address < end) {
                if (thread_out) *thread_out = entry->thread;
                if (sequence_out) *sequence_out = entry->sequence;
                if (domain_out) *domain_out = entry->domain;
                if (size_out) *size_out = entry->size;
                if (interior_out) *interior_out = 1;
                live_alloc_release();
                return 3;
            }
        }
    }
    live_alloc_release();
    return 0;
}

static int live_alloc_peek_any(uint64_t address, int allow_freed, uint64_t *thread_out, uint64_t *sequence_out,
                               enum witness_heap_allocator *domain_out, uint64_t *size_out, int *interior_out) {
    if (!address) return 0;
    if (interior_out) *interior_out = 0;
    if (size_out) *size_out = 0;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        const struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if ((entry->state == 1U || (allow_freed && entry->state == 2U)) && entry->address == address) {
            int was_live = (entry->state == 1U);
            if (thread_out) *thread_out = entry->thread;
            if (sequence_out) *sequence_out = entry->sequence;
            if (domain_out) *domain_out = entry->domain;
            if (size_out) *size_out = entry->size;
            live_alloc_release();
            return was_live ? 1 : 2;
        }
    }
    if (live_alloc_used > 0) {
        for (size_t i = 0; i < LIVE_ALLOC_CAPACITY; ++i) {
            const struct live_alloc_entry *entry = &live_allocs[i];
            if (entry->state == 0U || !entry->address || !entry->size) continue;
            if (entry->state == 2U && !allow_freed) continue;
            uint64_t end = entry->address <= UINT64_MAX - entry->size ? entry->address + entry->size : UINT64_MAX;
            if (address > entry->address && address < end) {
                if (thread_out) *thread_out = entry->thread;
                if (sequence_out) *sequence_out = entry->sequence;
                if (domain_out) *domain_out = entry->domain;
                if (size_out) *size_out = entry->size;
                if (interior_out) *interior_out = 1;
                live_alloc_release();
                return 3;
            }
        }
    }
    live_alloc_release();
    return 0;
}

static int live_alloc_take(uint64_t address, uint64_t *thread_out, uint64_t *sequence_out,
                           enum witness_heap_allocator *domain_out) {
    return live_alloc_take_inner(address, 0, thread_out, sequence_out, domain_out, NULL, NULL) == 1;
}

static int heap_shadow_find_freed_overlap(uint64_t address, uint64_t width,
                                          uint64_t *thread_out, uint64_t *sequence_out, uint64_t *overlap_addr_out) {
    if (!address || !width || !page_may_have_freed(address, width)) return 0;
    uint64_t end = address <= UINT64_MAX - width ? address + width : UINT64_MAX;
    live_alloc_acquire();
    for (size_t i = 0; i < LIVE_ALLOC_CAPACITY; ++i) {
        const struct live_alloc_entry *entry = &live_allocs[i];
        if (entry->state != 2U || !entry->address || !entry->size || !entry->sequence) continue;
        uint64_t e_end = entry->address <= UINT64_MAX - entry->size ? entry->address + entry->size : UINT64_MAX;
        if (entry->address < end && address < e_end) {
            *thread_out = entry->thread;
            *sequence_out = entry->sequence;
            if (overlap_addr_out) *overlap_addr_out = address >= entry->address ? address : entry->address;
            live_alloc_release();
            return 1;
        }
    }
    live_alloc_release();
    return 0;
}

#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
static void quarantine_detach_locked(const void *ptr) {
    if (!ptr || quarantine_count == 0) return;
    for (uint32_t i = 0; i < quarantine_count; ++i) {
        uint32_t idx = (quarantine_head + i) % HEAP_QUARANTINE_LIMIT;
        if (quarantine_ring[idx].ptr == ptr) {
            quarantine_ring[idx].ptr = NULL;
            quarantine_bytes -= quarantine_ring[idx].size;
            quarantine_ring[idx].size = 0;
        }
    }
}
#endif

static int quarantine_try_hold(void *ptr, size_t size) {
#if !defined(WL_LINK_WRAP_MALLOC) && !defined(__CPPCHECK__)
    (void)ptr;
    (void)size;
    return 0;
#else
    if (!ptr || size == 0 || size > HEAP_QUARANTINE_MAX_CHUNK) return 0;
    uint64_t addr = (uint64_t)(uintptr_t)ptr;
    void *evicted_ptrs[64];
    size_t evicted_count = 0;
    live_alloc_acquire();
    // Mark the shadow entry quarantined so double-frees never duplicate or corrupt the ring
    size_t start = live_alloc_slot(addr);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if (entry->address == addr) {
            if (entry->quarantined) {
                live_alloc_release();
                return 1;
            }
            entry->quarantined = 1U;
            break;
        }
    }
    while ((quarantine_count >= HEAP_QUARANTINE_LIMIT ||
            quarantine_bytes + size > HEAP_QUARANTINE_MAX_BYTES) &&
           quarantine_count > 0 && evicted_count < 64) {
        struct quarantine_slot old = quarantine_ring[quarantine_head];
        quarantine_head = (quarantine_head + 1U) % HEAP_QUARANTINE_LIMIT;
        --quarantine_count;
        quarantine_bytes -= old.size;
        if (old.ptr) {
            uint64_t old_addr = (uint64_t)(uintptr_t)old.ptr;
            size_t ostart = live_alloc_slot(old_addr);
            for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
                size_t idx = (ostart + offset) & (LIVE_ALLOC_CAPACITY - 1U);
                if (live_allocs[idx].state == 0U) break;
                if (live_allocs[idx].address == old_addr) {
                    live_allocs[idx].quarantined = 0U;
                    break;
                }
            }
            evicted_ptrs[evicted_count++] = old.ptr;
        }
    }
    int held = 0;
    if (quarantine_count < HEAP_QUARANTINE_LIMIT && quarantine_bytes + size <= HEAP_QUARANTINE_MAX_BYTES) {
        uint32_t tail = (quarantine_head + quarantine_count) % HEAP_QUARANTINE_LIMIT;
        quarantine_ring[tail] = (struct quarantine_slot){ ptr, size };
        ++quarantine_count;
        quarantine_bytes += size;
        held = 1;
    } else {
        for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
            size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
            if (live_allocs[index].state == 0U) break;
            if (live_allocs[index].address == addr) {
                live_allocs[index].quarantined = 0U;
                break;
            }
        }
    }
    live_alloc_release();
    for (size_t i = 0; i < evicted_count; ++i) {
        WL_REAL_FREE(evicted_ptrs[i]);
    }
    return held;
#endif
}

#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
static void quarantine_detach(const void *ptr) {
    if (!ptr) return;
    uint64_t addr = (uint64_t)(uintptr_t)ptr;
    live_alloc_acquire();
    size_t start = live_alloc_slot(addr);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        if (live_allocs[index].state == 0U) break;
        if (live_allocs[index].address == addr && live_allocs[index].quarantined) {
            live_allocs[index].quarantined = 0U;
            quarantine_detach_locked(ptr);
            break;
        }
    }
    live_alloc_release();
}
#endif

static int heap_shadow_should_quarantine(uint64_t address, size_t *size_out, int *already_quarantined_out) {
    if (!address) return 0;
    if (already_quarantined_out) *already_quarantined_out = 0;
    live_alloc_acquire();
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        const struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if (entry->address == address) {
            if (entry->quarantined) {
                if (already_quarantined_out) *already_quarantined_out = 1;
                live_alloc_release();
                return 0;
            }
            if (entry->size > 0 && entry->size <= HEAP_QUARANTINE_MAX_CHUNK) {
                *size_out = (size_t)entry->size;
                live_alloc_release();
                return 1;
            }
            break;
        }
    }
    live_alloc_release();
    return 0;
}

void __wl_heap_direct_enter(void) {
    ++wl_direct_c_heap;
}

void __wl_rust_alloc_guard_enter(void) {
    ++wl_in_rust_alloc;
}

void __wl_rust_alloc_guard_leave(void) {
    if (wl_in_rust_alloc > 0) --wl_in_rust_alloc;
}

int __wl_rust_quarantine_dealloc(uint64_t address, uint64_t size) {
    if (!address || !witness_recording_allowed()) return 0;
    live_alloc_clear_if_live(address);
    if (size > 0 && size <= HEAP_QUARANTINE_MAX_CHUNK) {
        size_t qsize = 0;
        int already_q = 0;
        if (heap_shadow_should_quarantine(address, &qsize, &already_q)) {
            return quarantine_try_hold((void *)(uintptr_t)address, qsize);
        }
        if (already_q) return 1;
        // Also quarantine untracked libstd System allocations so thread-local chunks
        // do not reuse addresses across concurrent threads during race analysis
        return quarantine_try_hold((void *)(uintptr_t)address, (size_t)size);
    }
    return 0;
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
    ++wl_direct_c_heap;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    uint64_t allocation_thread = 0;
    uint64_t allocation = witness_heap_thread_origin(&allocation_thread);
    int qualified = c_allocator_qualified(0);
    if (!qualified || !address || !heap_token_available(allocation)) allocation = allocation_thread = 0;
    uint64_t live_thread = 0;
    uint64_t live_sequence = 0;
    enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
    int live_found = live_alloc_take_inner(address, 1, &live_thread, &live_sequence, &live_domain, NULL, NULL);
    if (!allocation && qualified && live_found && live_sequence) {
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
    wl_last_heap_access_addr = address;
    uint64_t allocation_thread = 0;
    uint64_t allocation = witness_heap_thread_origin(&allocation_thread);
    heap_foreign_access(id, address, allocation, allocation_thread, width, mode, atomic, language);
    witness_probe_leave();
    errno = saved_errno;
}

uint64_t __wl_heap_allocate(uint32_t id, uint64_t address, uint64_t size, uint32_t zeroed, uint32_t language) {
    if (wl_direct_c_heap > 0) --wl_direct_c_heap;
    if (address) live_alloc_clear_range(address, size);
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
            live_alloc_insert_sized(address, size, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
        }
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return transfer_lost ? 0 : sequence;
}

uint64_t __wl_heap_free_attempt(uint32_t id, uint64_t address, uint64_t allocation_sequence, uint32_t language) {
    ++wl_direct_c_heap;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    char site[64];
    uint64_t sequence = 0;
    if (heap_site(site, sizeof(site), "free", id, language)) {
        int qualified = c_allocator_qualified(0);
        uint64_t live_thread = 0;
        uint64_t live_sequence = 0;
        enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
        int live_found = live_alloc_take_inner(address, 1, &live_thread, &live_sequence, &live_domain, NULL, NULL);
        uint64_t resolved = qualified && address && heap_token_available(allocation_sequence) ? allocation_sequence : 0;
        uint64_t resolved_thread = 0;
        if (!resolved && qualified && live_found && live_sequence) {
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
    ++wl_direct_c_heap;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    char site[64];
    uint64_t sequence = 0;
    if (heap_site(site, sizeof(site), "free", id, language)) {
        live_alloc_clear_if_live(address);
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
    ++wl_direct_c_heap;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    char site[64];
    uint64_t sequence = 0;
    if (heap_site(site, sizeof(site), "free", id, language)) {
        (void)live_alloc_take(address, NULL, NULL, NULL);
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
    if (wl_direct_c_heap > 0) --wl_direct_c_heap;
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
    ++wl_direct_c_heap;
    wl_realloc_resolved_addr = 0;
    wl_realloc_resolved_seq = 0;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    if (!heap_token_available(allocation_sequence)) allocation_sequence = 0;
    uint64_t resolved_seq = allocation_sequence;
    uint64_t resolved_thread = 0;
    int reallocator_ok = c_reallocator_qualified();
    if (address && !resolved_seq && reallocator_ok) {
        uint64_t live_thread = 0;
        uint64_t live_seq = 0;
        enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
        int found = live_alloc_peek_any(address, 1, &live_thread, &live_seq, &live_domain, NULL, NULL);
        if (found && live_seq) {
            uint64_t self = witness_thread_id();
            resolved_seq = live_seq;
            resolved_thread = live_thread == self ? 0 : live_thread;
            if (found == 1 && live_domain == WITNESS_HEAP_ALLOCATOR_C_MALLOC) {
                wl_realloc_resolved_addr = address;
                wl_realloc_resolved_seq = live_seq;
            }
        }
    }
    unsigned reason = !size ? 1 : address && !resolved_seq ? 2 : !reallocator_ok ? 3 : 0;
    int qualified = reason == 0;
    uint64_t sequence = 0;
    char site[64];
    if (heap_site(site, sizeof(site), "free", id, language)) {
        sequence = witness_heap_free_attempt_layout(site, address, qualified && address ? resolved_seq : 0,
            qualified && address ? resolved_thread : 0, 0, 0,
            qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE, reason, WITNESS_REALLOC_ATTEMPT);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return qualified ? sequence : 0;
}

uint64_t __wl_heap_realloc_result(uint32_t free_id, uint32_t alloc_id, uint64_t attempt_sequence,
                                  uint64_t old_address, uint64_t old_base, uint64_t old_sequence, uint64_t address,
                                  uint64_t size, uint32_t language) {
    if (wl_direct_c_heap > 0) --wl_direct_c_heap;
    if (!old_sequence && old_address && wl_realloc_resolved_addr == old_address && wl_realloc_resolved_seq) {
        old_base = old_address;
        old_sequence = wl_realloc_resolved_seq;
    }
    wl_realloc_resolved_addr = 0;
    wl_realloc_resolved_seq = 0;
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
        live_alloc_clear_range(address, size);
        if (heap_site(site, sizeof(site), "alloc", alloc_id, language)) {
            sequence = witness_heap_allocate(site, address, size, qualified);
            if (qualified && size && sequence && !transfer_lost) {
                live_alloc_insert_sized(address, size, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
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
    if (address) live_alloc_clear_range(address, size);
    uint32_t id = (uint32_t)(rust_alloc_sites >> 32);
    if (!id || !address || !size || !valid_rust_layout(size, alignment)) return;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    if (heap_site(site, sizeof(site), "alloc", id, 1)) {
        uint64_t sequence = witness_heap_allocate_layout(site, address, size, alignment, WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
        if (sequence && !transfer_lost) {
            live_alloc_insert_sized(address, size, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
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
    int live_found = live_alloc_take_inner(address, 1, &live_thread, &live_sequence, &live_domain, NULL, NULL);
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

// Keep live_allocs coherent across unobserved allocations and frees inside prebuilt libstd
void __wl_rust_untracked_alloc(uint64_t address) {
    if (address) live_alloc_clear_range(address, 1U);
}

void __wl_rust_untracked_alloc_sized(uint64_t address, uint64_t size) {
    if (address) live_alloc_clear_range(address, size > 0U ? size : 1U);
}

void __wl_rust_untracked_dealloc(uint64_t address) {
    if (address) live_alloc_clear_if_live(address);
}

#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
void *__wrap_malloc(size_t size) {
    void *ptr = WL_REAL_MALLOC(size);
    if (!ptr || wl_in_rust_alloc > 0 || wl_in_malloc_wrap > 0) return ptr;
    if (wl_direct_c_heap > 0) {
        live_alloc_clear_range((uint64_t)(uintptr_t)ptr, (uint64_t)size);
        return ptr;
    }
    if (!witness_recording_allowed()) return ptr;
    int saved_errno = errno;
    wl_in_malloc_wrap = 1;
    if (witness_probe_enter()) {
        int qualified = c_allocator_qualified(0);
        uint64_t seq = witness_heap_allocate("wl-wrap-heap-alloc", (uint64_t)(uintptr_t)ptr, (uint64_t)size, qualified);
        if (qualified && size > 0 && seq && !transfer_lost) {
            live_alloc_insert_sized((uint64_t)(uintptr_t)ptr, (uint64_t)size, witness_thread_id(), seq, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
        }
        witness_probe_leave();
    } else {
        live_alloc_clear_range((uint64_t)(uintptr_t)ptr, (uint64_t)size);
    }
    wl_in_malloc_wrap = 0;
    errno = saved_errno;
    return ptr;
}

void *__wrap_calloc(size_t count, size_t size) {
    void *ptr = WL_REAL_CALLOC(count, size);
    if (!ptr || wl_in_rust_alloc > 0 || wl_in_malloc_wrap > 0) return ptr;
    uint64_t total = (count != 0 && size > UINT64_MAX / count) ? 0U : (uint64_t)count * (uint64_t)size;
    if (wl_direct_c_heap > 0) {
        live_alloc_clear_range((uint64_t)(uintptr_t)ptr, total);
        return ptr;
    }
    if (!witness_recording_allowed()) return ptr;
    int saved_errno = errno;
    wl_in_malloc_wrap = 1;
    if (witness_probe_enter()) {
        int qualified = total > 0 && c_allocator_qualified(1);
        uint64_t seq = witness_heap_allocate("wl-wrap-heap-alloc", (uint64_t)(uintptr_t)ptr, total, qualified);
        if (qualified && seq && !transfer_lost) {
            live_alloc_insert_sized((uint64_t)(uintptr_t)ptr, total, witness_thread_id(), seq, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
        }
        witness_probe_leave();
    } else {
        live_alloc_clear_range((uint64_t)(uintptr_t)ptr, total);
    }
    wl_in_malloc_wrap = 0;
    errno = saved_errno;
    return ptr;
}

void *__wrap_realloc(void *ptr, size_t size) {
    if (ptr) quarantine_detach(ptr);
    if (wl_in_rust_alloc > 0 || wl_in_malloc_wrap > 0 || wl_direct_c_heap > 0 || !witness_recording_allowed()) {
        void *next = WL_REAL_REALLOC(ptr, size);
        if (next && wl_in_rust_alloc == 0 && wl_in_malloc_wrap == 0) {
            live_alloc_clear_range((uint64_t)(uintptr_t)next, (uint64_t)size);
        }
        return next;
    }
    int saved_errno = errno;
    wl_in_malloc_wrap = 1;
    uint64_t old_addr = (uint64_t)(uintptr_t)ptr;
    uint64_t attempt_seq = 0;
    int qualified = c_reallocator_qualified();
    int old_live_c = 0;
    if (witness_probe_enter()) {
        uint64_t live_thread = 0;
        uint64_t live_seq = 0;
        enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
        int found = old_addr ? live_alloc_peek_any(old_addr, 1, &live_thread, &live_seq, &live_domain, NULL, NULL) : 0;
        uint64_t self = witness_thread_id();
        uint64_t rseq = (qualified && found) ? live_seq : 0;
        uint64_t rthr = (qualified && found && live_thread != self) ? live_thread : 0;
        old_live_c = (found == 1 && live_domain == WITNESS_HEAP_ALLOCATOR_C_MALLOC);
        if (old_addr && size > 0 && qualified && found) {
            attempt_seq = witness_heap_free_attempt_layout("wl-wrap-heap-free", old_addr, rseq, rthr, 0, 0,
                WITNESS_HEAP_ALLOCATOR_C_MALLOC, 0, WITNESS_REALLOC_ATTEMPT);
        }
        witness_probe_leave();
    }
    void *next = WL_REAL_REALLOC(ptr, size);
    int target_errno = errno;
    if (witness_probe_enter()) {
        if (attempt_seq) {
            witness_heap_free_complete("wl-wrap-heap-free", attempt_seq,
                (old_addr && next) ? WITNESS_REALLOC_RELEASED : WITNESS_REALLOC_RETAINED);
        }
        if (old_addr && next && old_live_c) {
            (void)live_alloc_take(old_addr, NULL, NULL, NULL);
        }
        if (next) {
            uint64_t naddr = (uint64_t)(uintptr_t)next;
            live_alloc_clear_range(naddr, (uint64_t)size);
            uint64_t nseq = witness_heap_allocate("wl-wrap-heap-alloc", naddr, (uint64_t)size, qualified);
            if (qualified && size > 0 && nseq && !transfer_lost) {
                live_alloc_insert_sized(naddr, (uint64_t)size, witness_thread_id(), nseq, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
            }
        }
        witness_probe_leave();
    }
    wl_in_malloc_wrap = 0;
    errno = target_errno ? target_errno : saved_errno;
    return next;
}

void __wrap_free(void *ptr) {
    if (!ptr || wl_in_rust_alloc > 0 || wl_in_malloc_wrap > 0) {
        WL_REAL_FREE(ptr);
        return;
    }
    uint64_t addr = (uint64_t)(uintptr_t)ptr;
    if (wl_direct_c_heap > 0) {
        size_t qsize = 0;
        int already_q = 0;
        if (witness_recording_allowed()) {
            if (heap_shadow_should_quarantine(addr, &qsize, &already_q)) {
                if (quarantine_try_hold(ptr, qsize)) return;
            } else if (already_q) {
                return;
            }
        }
        WL_REAL_FREE(ptr);
        return;
    }
    if (!witness_recording_allowed()) {
        WL_REAL_FREE(ptr);
        return;
    }
    int saved_errno = errno;
    wl_in_malloc_wrap = 1;
    uint64_t attempt_seq = 0;
    int hold_in_quarantine = 0;
    size_t qsize = 0;
    if (witness_probe_enter()) {
        int qualified = c_allocator_qualified(0);
        uint64_t live_thread = 0;
        uint64_t live_seq = 0;
        uint64_t live_size = 0;
        enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
        int interior = 0;
        int found = live_alloc_take_inner(addr, 1, &live_thread, &live_seq, &live_domain, &live_size, &interior);
        uint64_t self = witness_thread_id();
        uint64_t rseq = (qualified && found) ? live_seq : 0;
        uint64_t rthr = (qualified && found && live_thread != self) ? live_thread : 0;
        attempt_seq = witness_heap_free_attempt_layout("wl-wrap-heap-free", addr, rseq, rthr, 0, 0,
            qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE, 0, WITNESS_FREE_ATTEMPT);
        if (found == 1 && !interior && live_domain == WITNESS_HEAP_ALLOCATOR_C_MALLOC &&
            live_size > 0 && live_size <= HEAP_QUARANTINE_MAX_CHUNK) {
            hold_in_quarantine = 1;
            qsize = (size_t)live_size;
        }
        witness_probe_leave();
    }
    int skip_real_free = 0;
    if (hold_in_quarantine) {
        skip_real_free = quarantine_try_hold(ptr, qsize);
    } else {
        size_t unused_qsize = 0;
        int already_q = 0;
        (void)heap_shadow_should_quarantine(addr, &unused_qsize, &already_q);
        if (already_q) skip_real_free = 1;
    }
    if (!skip_real_free) {
        WL_REAL_FREE(ptr);
    }
    if (attempt_seq && witness_probe_enter()) {
        witness_heap_free_complete("wl-wrap-heap-free", attempt_seq, WITNESS_RELEASE_OBSERVED);
        witness_probe_leave();
    }
    wl_in_malloc_wrap = 0;
    errno = saved_errno;
}
#endif

void __wl_heap_access(uint32_t id, uint64_t address, uint64_t allocation_sequence,
                      uint32_t width, uint32_t mode, uint32_t atomic, uint32_t language) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    wl_last_heap_access_addr = address;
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
    wl_last_heap_access_addr = address;
    heap_foreign_access(id, address, allocation_sequence, allocation_thread, width, mode, atomic, language);
    witness_probe_leave();
    errno = saved_errno;
}

static void check_runtime_uaf(const char *site, uint64_t address, uint32_t width, uint32_t mode) {
    if (!address || !width) return;
    if (wl_last_heap_access_addr == address) {
        wl_last_heap_access_addr = 0;
        return;
    }
    wl_last_heap_access_addr = 0;
    // Clear any munmap'd large heap shadow entry whose VA range Linux reused for this thread's stack.
    volatile uint8_t stack_probe = 0;
    uint64_t stack_addr = (uint64_t)(uintptr_t)&stack_probe;
    if (page_may_have_freed(stack_addr, 1U)) {
        live_alloc_clear_range(stack_addr, 1U);
    }
    uint64_t alloc_thread = 0;
    uint64_t alloc_seq = 0;
    uint64_t overlap_addr = address;
    if (heap_shadow_find_freed_overlap(address, width, &alloc_thread, &alloc_seq, &overlap_addr)) {
        uint32_t emit_width = (width == 1U || width == 2U || width == 4U || width == 8U) ? width : 1U;
        uint64_t emit_addr = emit_width == width ? address : overlap_addr;
        uint64_t self = witness_thread_id();
        if (alloc_thread && alloc_thread != self) {
            witness_heap_foreign_access(site, emit_addr, alloc_seq, alloc_thread, emit_width, mode, 0);
        } else {
            witness_heap_access(site, emit_addr, alloc_seq, emit_width, mode, 0);
        }
    }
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
        check_runtime_uaf(site, address, width, kind == 4 ? 0U : 1U);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

void __wl_record_memrange(uint32_t kind, uint32_t id, uint64_t address, uint64_t length) {
    int saved_errno = errno;
    if (!address || !length || !witness_probe_enter()) { errno = saved_errno; return; }
    uint32_t clamped = length > 4096U ? 4096U : (uint32_t)length;
    if (length > 4096U) witness_record_dropped();
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    const char *operation = kind == 4 ? "read" : "write";
    if (format_site(site, sizeof(site), lang, operation, "addr", "1", id)) {
        witness_event(kind == 4 ? WITNESS_READ : WITNESS_WRITE, site, 0, address);
        if (clamped > 1U) {
            uint32_t step = clamped <= 64U ? 1U : (clamped + 63U) / 64U;
            for (uint32_t off = step; off < clamped; off += step) {
                witness_event(kind == 4 ? WITNESS_READ : WITNESS_WRITE, site, 0, address + off);
            }
            if ((clamped - 1U) % step != 0U) {
                witness_event(kind == 4 ? WITNESS_READ : WITNESS_WRITE, site, 0, address + clamped - 1U);
            }
        }
        check_runtime_uaf(site, address, clamped, kind == 4 ? 0U : 1U);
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
