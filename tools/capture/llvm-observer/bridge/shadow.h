// Runtime heap interval and generation shadow table with page bloom filter
// Tracks live and freed allocations across C and Rust allocators without allocating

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

static size_t live_alloc_slot(uint64_t address) {
    return (size_t)((address * UINT64_C(11400714819323198485)) >> 50) & (LIVE_ALLOC_CAPACITY - 1U);
}

static uint64_t clamped_end(uint64_t base, uint64_t size) {
    return base <= UINT64_MAX - size ? base + size : UINT64_MAX;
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
        if (atomic_load_explicit(&freed_page_bloom[p & (HEAP_PAGE_BLOOM_SIZE - 1U)], memory_order_relaxed) != 0U) {
            return 1;
        }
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

static void live_alloc_clear_range_locked(uint64_t address, uint64_t size) {
    uint64_t end = size > 0 ? clamped_end(address, size) : clamped_end(address, 1U);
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
            uint64_t e_end = clamped_end(entry->address, entry->size);
            if (entry->address < end && address < e_end) {
                entry_clear_locked(entry);
            }
        }
    }
}

static void live_alloc_clear_range(uint64_t address, uint64_t size) {
    if (!address) return;
    live_alloc_acquire();
    live_alloc_clear_range_locked(address, size);
    live_alloc_release();
}

static void live_alloc_insert_sized(uint64_t address, uint64_t size, uint64_t thread, uint64_t sequence,
                                    enum witness_heap_allocator domain) {
    if (!address || !sequence || domain == WITNESS_HEAP_ALLOCATOR_NONE) return;
    // Clear overlapping stale entries and insert atomically under one spinlock acquisition
    live_alloc_acquire();
    live_alloc_clear_range_locked(address, size);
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

static struct live_alloc_entry *live_alloc_find_locked(uint64_t address, int allow_freed, int *is_interior) {
    *is_interior = 0;
    size_t start = live_alloc_slot(address);
    for (size_t offset = 0; offset < LIVE_ALLOC_CAPACITY; ++offset) {
        size_t index = (start + offset) & (LIVE_ALLOC_CAPACITY - 1U);
        struct live_alloc_entry *entry = &live_allocs[index];
        if (entry->state == 0U) break;
        if ((entry->state == 1U || (allow_freed && entry->state == 2U)) && entry->address == address) {
            return entry;
        }
    }
    if (live_alloc_used > 0) {
        for (size_t i = 0; i < LIVE_ALLOC_CAPACITY; ++i) {
            struct live_alloc_entry *entry = &live_allocs[i];
            if (entry->state == 0U || !entry->address || !entry->size) continue;
            if (entry->state == 2U && !allow_freed) continue;
            uint64_t end = clamped_end(entry->address, entry->size);
            if (address > entry->address && address < end) {
                *is_interior = 1;
                return entry;
            }
        }
    }
    return NULL;
}

static int live_alloc_query(uint64_t address, int allow_freed, int mark_freed,
                            uint64_t *thread_out, uint64_t *sequence_out,
                            enum witness_heap_allocator *domain_out, uint64_t *size_out, int *interior_out) {
    if (!address) return 0;
    if (interior_out) *interior_out = 0;
    if (size_out) *size_out = 0;
    live_alloc_acquire();
    int is_interior = 0;
    struct live_alloc_entry *entry = live_alloc_find_locked(address, allow_freed, &is_interior);
    if (!entry) {
        live_alloc_release();
        return 0;
    }
    if (thread_out) *thread_out = entry->thread;
    if (sequence_out) *sequence_out = entry->sequence;
    if (domain_out) *domain_out = entry->domain;
    if (size_out) *size_out = entry->size;
    if (is_interior) {
        if (interior_out) *interior_out = 1;
        live_alloc_release();
        return 3;
    }
    int was_live = (entry->state == 1U);
    if (mark_freed) {
        entry->state = 2U;
        if (was_live && entry->size > 0 && entry->bloomed == 0U) {
            entry->bloomed = bloom_add_locked(entry->address, entry->size);
        }
    }
    live_alloc_release();
    return was_live ? 1 : 2;
}

static int live_alloc_take_inner(uint64_t address, int allow_freed, uint64_t *thread_out, uint64_t *sequence_out,
                                 enum witness_heap_allocator *domain_out, uint64_t *size_out, int *interior_out) {
    return live_alloc_query(address, allow_freed, 1, thread_out, sequence_out, domain_out, size_out, interior_out);
}

static int live_alloc_peek_any(uint64_t address, int allow_freed, uint64_t *thread_out, uint64_t *sequence_out,
                               enum witness_heap_allocator *domain_out, uint64_t *size_out, int *interior_out) {
    return live_alloc_query(address, allow_freed, 0, thread_out, sequence_out, domain_out, size_out, interior_out);
}

static int live_alloc_take(uint64_t address, uint64_t *thread_out, uint64_t *sequence_out,
                           enum witness_heap_allocator *domain_out) {
    return live_alloc_take_inner(address, 0, thread_out, sequence_out, domain_out, NULL, NULL) == 1;
}

// Generation-guarded retirement prevents a non-quarantined realloc from retiring a newer concurrent generation at the same address
static int live_alloc_take_generation(uint64_t address, uint64_t expected_sequence) {
    if (!address) return 0;
    live_alloc_acquire();
    int is_interior = 0;
    struct live_alloc_entry *entry = live_alloc_find_locked(address, 0, &is_interior);
    if (!entry || is_interior || entry->state != 1U ||
        (expected_sequence != 0U && entry->sequence != expected_sequence)) {
        live_alloc_release();
        return 0;
    }
    entry->state = 2U;
    if (entry->size > 0 && entry->bloomed == 0U) {
        entry->bloomed = bloom_add_locked(entry->address, entry->size);
    }
    live_alloc_release();
    return 1;
}

static int heap_shadow_find_freed_overlap(uint64_t address, uint64_t width,
                                          uint64_t *thread_out, uint64_t *sequence_out, uint64_t *overlap_addr_out) {
    if (!address || !width || !page_may_have_freed(address, width)) return 0;
    uint64_t end = clamped_end(address, width);
    live_alloc_acquire();
    for (size_t i = 0; i < LIVE_ALLOC_CAPACITY; ++i) {
        const struct live_alloc_entry *entry = &live_allocs[i];
        if (entry->state != 2U || !entry->address || !entry->size || !entry->sequence) continue;
        uint64_t e_end = clamped_end(entry->address, entry->size);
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
