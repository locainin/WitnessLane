// Linker --wrap interceptors for libc malloc/calloc/realloc/free
// Covers indirect, FFI, and library allocator calls outside direct IR instrumentation

#if defined(WL_LINK_WRAP_MALLOC) || defined(__CPPCHECK__)
void *__wrap_malloc(size_t size) {
    void *ptr = WL_REAL_MALLOC(size);
    if (!ptr || wl_in_rust_alloc > 0 || wl_in_malloc_wrap > 0) return ptr;
    if (wl_direct_c_heap > 0) {
        live_alloc_clear_range((uint64_t)(uintptr_t)ptr, (uint64_t)size);
        return ptr;
    }
    if (!witness_thread_registered()) {
        live_alloc_clear_range((uint64_t)(uintptr_t)ptr, (uint64_t)size);
        return ptr;
    }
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
    if (!witness_thread_registered()) {
        live_alloc_clear_range((uint64_t)(uintptr_t)ptr, total);
        return ptr;
    }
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

// Instrumentation policy: tracked C reallocs <= HEAP_QUARANTINE_MAX_CHUNK allocate a fresh block,
// copy min(old_size, new_size), and quarantine the old pointer rather than resizing in place;
// on allocation failure returns NULL without touching or retiring ptr.
static void *realloc_with_quarantine(void *ptr, size_t old_size, size_t new_size) {
    void *fresh = WL_REAL_MALLOC(new_size);
    if (!fresh) return NULL;
    size_t copy_len = old_size < new_size ? old_size : new_size;
    if (copy_len > 0) memcpy(fresh, ptr, copy_len);
    int saved_errno = errno;
    if (!quarantine_try_hold(ptr, old_size)) {
        WL_REAL_FREE(ptr);
    }
    errno = saved_errno;
    return fresh;
}

void *__wrap_realloc(void *ptr, size_t size) {
    if (ptr) quarantine_detach(ptr);
    if (wl_in_rust_alloc > 0 || wl_in_malloc_wrap > 0 || !witness_thread_registered()) {
        void *next = WL_REAL_REALLOC(ptr, size);
        if (next && wl_in_rust_alloc == 0 && wl_in_malloc_wrap == 0) {
            live_alloc_clear_range((uint64_t)(uintptr_t)next, (uint64_t)size);
        }
        return next;
    }
    if (wl_direct_c_heap > 0) {
        void *next = NULL;
        int used_quarantine = 0;
        if (ptr && size > 0) {
            uint64_t live_size = 0;
            enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
            int found = live_alloc_peek_any((uint64_t)(uintptr_t)ptr, 0, NULL, NULL, &live_domain, &live_size, NULL);
            if (found == 1 && live_domain == WITNESS_HEAP_ALLOCATOR_C_MALLOC &&
                live_size > 0 && live_size <= HEAP_QUARANTINE_MAX_CHUNK) {
                next = realloc_with_quarantine(ptr, (size_t)live_size, size);
                used_quarantine = 1;
            }
        }
        if (!used_quarantine) {
            next = WL_REAL_REALLOC(ptr, size);
        }
        if (next) {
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
    uint64_t old_live_size = 0;
    uint64_t old_live_seq = 0;
    if (witness_probe_enter()) {
        uint64_t live_thread = 0;
        uint64_t live_seq = 0;
        enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
        int found = old_addr ? live_alloc_peek_any(old_addr, 1, &live_thread, &live_seq, &live_domain, &old_live_size, NULL) : 0;
        uint64_t self = witness_thread_id();
        uint64_t rseq = (qualified && found) ? live_seq : 0;
        uint64_t rthr = (qualified && found && live_thread != self) ? live_thread : 0;
        old_live_c = (found == 1 && live_domain == WITNESS_HEAP_ALLOCATOR_C_MALLOC);
        old_live_seq = old_live_c ? live_seq : 0;
        if (old_addr && size > 0 && qualified && found) {
            attempt_seq = witness_heap_free_attempt_layout("wl-wrap-heap-free", old_addr, rseq, rthr, 0, 0,
                WITNESS_HEAP_ALLOCATOR_C_MALLOC, 0, WITNESS_REALLOC_ATTEMPT);
        }
        witness_probe_leave();
    }
    void *next = (ptr && size > 0 && old_live_c && old_live_size > 0 && old_live_size <= HEAP_QUARANTINE_MAX_CHUNK)
        ? realloc_with_quarantine(ptr, (size_t)old_live_size, size)
        : WL_REAL_REALLOC(ptr, size);
    int target_errno = errno;
    if (witness_probe_enter()) {
        if (attempt_seq) {
            witness_heap_free_complete("wl-wrap-heap-free", attempt_seq,
                (old_addr && next) ? WITNESS_REALLOC_RELEASED : WITNESS_REALLOC_RETAINED);
        }
        if (old_addr && next && old_live_c) {
            (void)live_alloc_take_generation(old_addr, old_live_seq);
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
    if (!witness_thread_registered()) {
        live_alloc_clear_if_live(addr);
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
        if (qualified && !found && is_current_thread_stack_addr(addr)) {
            attempt_seq = witness_heap_non_heap_free_attempt("wl-wrap-heap-free", addr, 1U, qualified);
        } else {
            attempt_seq = witness_heap_free_attempt_layout("wl-wrap-heap-free", addr, rseq, rthr, 0, 0,
                qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE, 0, WITNESS_FREE_ATTEMPT);
        }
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
