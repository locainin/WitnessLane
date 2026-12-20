// Native observer bridge translation unit
// Assembles shared ABI declarations, allocator qualification, and modular bridge headers

#define _GNU_SOURCE
#include "witness.h"

#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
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
void __wl_rust_direct_enter(void);
void __wl_rust_direct_leave(void);
void __wl_rust_alloc_guard_enter(void);
void __wl_rust_alloc_guard_leave(void);
int __wl_rust_quarantine_dealloc(uint64_t address, uint64_t size);
void __wl_rust_global_alloc(uint64_t address, uint64_t size, uint64_t alignment);
uint64_t __wl_rust_global_realloc_attempt(uint64_t address, uint64_t old_size, uint64_t alignment);
void __wl_rust_global_realloc_result(uint64_t attempt_sequence, uint64_t old_address, uint64_t new_address,
                                     uint64_t new_size, uint64_t alignment);
uint64_t __wl_rust_global_dealloc_attempt(uint64_t address, uint64_t size, uint64_t alignment);
void __wl_rust_global_dealloc_complete(uint64_t attempt_sequence);
void __wl_record_memrange(uint32_t kind, uint32_t id8, uint32_t id1, uint64_t address, uint64_t length);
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
void __wl_record_fence(uint32_t id);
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

#include "bridge/shadow.h"
#include "bridge/quarantine.h"
#include "bridge/heap-hooks.h"
#include "bridge/wrap-alloc.h"
#include "bridge/memory-events.h"
