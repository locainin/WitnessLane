// Bounded FIFO heap quarantine ring and thread-local allocator reentry guards
// Delays address reuse so post-free accesses and double-frees remain observable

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
static _Thread_local int wl_direct_rust_heap;
static _Thread_local int wl_in_rust_alloc;
static _Thread_local uint64_t wl_last_heap_access_addr;
static _Thread_local uint64_t wl_realloc_resolved_addr;
static _Thread_local uint64_t wl_realloc_resolved_seq;
static _Thread_local uint64_t wl_rust_realloc_old_addr;
static _Thread_local uint64_t wl_rust_realloc_old_seq;
static _Thread_local uint64_t wl_rust_global_realloc_old_seq;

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

void __wl_heap_direct_enter(void) {
    ++wl_direct_c_heap;
}

void __wl_rust_direct_enter(void) {
    ++wl_direct_rust_heap;
}

void __wl_rust_direct_leave(void) {
    if (wl_direct_rust_heap > 0) --wl_direct_rust_heap;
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

static _Thread_local uint64_t wl_stack_low;
static _Thread_local uint64_t wl_stack_high;
static _Thread_local int wl_stack_bounds_loaded;

// Detects stack pointers passed indirectly to free() via struct fields, SBO buffers, or FFI
static int is_current_thread_stack_addr(uint64_t address) {
#if defined(__GLIBC__) && defined(__linux__)
    if (!address) return 0;
    volatile uint8_t probe = 0;
    uint64_t sp = (uint64_t)(uintptr_t)&probe;
    // Fast-path reject for heap addresses far from the current stack frame (16 MiB window)
    uint64_t dist = address >= sp ? address - sp : sp - address;
    if (!wl_stack_bounds_loaded && dist > (UINT64_C(16) * 1024U * 1024U)) return 0;
    if (!wl_stack_bounds_loaded) {
        int saved_errno = errno;
#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
        int prev_wrap = wl_in_malloc_wrap;
        wl_in_malloc_wrap = 1;
#endif
        pthread_attr_t attr;
        if (pthread_getattr_np(pthread_self(), &attr) == 0) {
            void *base = NULL;
            size_t size = 0;
            if (pthread_attr_getstack(&attr, &base, &size) == 0 && base && size > 0) {
                uint64_t low = (uint64_t)(uintptr_t)base;
                wl_stack_low = low;
                wl_stack_high = clamped_end(low, (uint64_t)size);
            }
            (void)pthread_attr_destroy(&attr);
        }
#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
        wl_in_malloc_wrap = prev_wrap;
#endif
        errno = saved_errno;
        wl_stack_bounds_loaded = 1;
    }
    return wl_stack_low != 0 && address >= wl_stack_low && address < wl_stack_high;
#else
    (void)address;
    return 0;
#endif
}
