// Compiler-inserted C and Rust heap allocation, release, transfer, and access hooks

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

static _Thread_local uint64_t wl_wrap_free_attempt_seq = 0;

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
        if (qualified && address && !allocation && !live_found && is_current_thread_stack_addr(address)) {
            sequence = witness_heap_non_heap_free_attempt("wl-wrap-heap-free", address, 1U, qualified);
            wl_wrap_free_attempt_seq = sequence;
        } else {
            sequence = witness_heap_foreign_free_attempt(site, address, allocation, allocation_thread, qualified);
        }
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
        if (qualified && address && !resolved && !live_found && is_current_thread_stack_addr(address)) {
            sequence = witness_heap_non_heap_free_attempt("wl-wrap-heap-free", address, 1U, qualified);
            wl_wrap_free_attempt_seq = sequence;
        } else {
            sequence = witness_heap_free_attempt_layout(site, address, resolved, resolved_thread, 0, 0,
                qualified ? WITNESS_HEAP_ALLOCATOR_C_MALLOC : WITNESS_HEAP_ALLOCATOR_NONE, 0, WITNESS_FREE_ATTEMPT);
        }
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
    if (wl_wrap_free_attempt_seq && attempt_sequence == wl_wrap_free_attempt_seq) {
        wl_wrap_free_attempt_seq = 0;
        witness_heap_free_complete("wl-wrap-heap-free", attempt_sequence, WITNESS_RELEASE_OBSERVED);
    } else if (heap_site(site, sizeof(site), "free", id, language)) {
        witness_heap_free_complete(site, attempt_sequence, WITNESS_RELEASE_OBSERVED);
    } else witness_record_dropped();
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
        if (heap_site(site, sizeof(site), "free", free_id, language)) {
            witness_heap_free_complete(site, attempt_sequence,
                old_address && address ? WITNESS_REALLOC_RELEASED : WITNESS_REALLOC_RETAINED);
        } else witness_record_dropped();
        if (old_address && address) (void)live_alloc_take_generation(old_address, old_sequence);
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
    if (!id || !address || !valid_rust_layout(size, alignment)) return 0;
    uint64_t live_thread = 0;
    uint64_t live_sequence = 0;
    enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
    int live_found = live_alloc_take_inner(address, 1, &live_thread, &live_sequence, &live_domain, NULL, NULL);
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
    wl_rust_realloc_old_addr = 0;
    wl_rust_realloc_old_seq = 0;
    uint32_t id = (uint32_t)(rust_alloc_sites & 0xffffffffU);
    if (!id || !address || !valid_rust_layout(old_size, alignment)) return 0;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    uint64_t live_thread = 0;
    uint64_t live_sequence = 0;
    enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
    // Peek without retiring yet so a failed (OOM) realloc leaves the old generation live in live_allocs
    int live_found = live_alloc_peek_any(address, 1, &live_thread, &live_sequence, &live_domain, NULL, NULL);
    uint64_t self = witness_thread_id();
    uint64_t resolved = live_found ? live_sequence : 0;
    uint64_t resolved_thread = live_found && live_thread != self ? live_thread : 0;
    wl_rust_realloc_old_addr = address;
    wl_rust_realloc_old_seq = live_found == 1 ? live_sequence : 0;
    uint64_t sequence = 0;
    char site[64];
    if (heap_site(site, sizeof(site), "free", id, 1)) {
        sequence = witness_heap_free_attempt_layout(site, address, resolved, resolved_thread, old_size, alignment,
            WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL, 0, WITNESS_FREE_ATTEMPT);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

void __wl_rust_heap_realloc_result(uint64_t attempt_sequence, uint64_t new_address, uint64_t new_size, uint64_t alignment) {
    uint64_t old_address = wl_rust_realloc_old_addr;
    uint64_t old_seq = wl_rust_realloc_old_seq;
    wl_rust_realloc_old_addr = 0;
    wl_rust_realloc_old_seq = 0;
    if (!new_address) return;
    if (old_address && old_address != new_address) {
        (void)live_alloc_take_generation(old_address, old_seq);
    }
    __wl_rust_heap_free_complete(attempt_sequence);
    __wl_rust_heap_allocate(new_address, new_size, alignment);
}

// GlobalAlloc hooks cover prebuilt liballoc/libstd allocations outside immediate IR-instrumented calls
void __wl_rust_global_alloc(uint64_t address, uint64_t size, uint64_t alignment) {
    if (!address) return;
    live_alloc_clear_range(address, size > 0U ? size : 1U);
    if (wl_direct_rust_heap > 0 && (uint32_t)(rust_alloc_sites >> 32) != 0U) return;
    if (!size || !valid_rust_layout(size, alignment) || wl_in_rust_alloc > 0 || !witness_thread_registered()) return;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    uint64_t sequence = witness_heap_allocate_layout("wl-wrap-heap-alloc", address, size, alignment, WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
    if (sequence && !transfer_lost) {
        live_alloc_insert_sized(address, size, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
    }
    witness_probe_leave();
    errno = saved_errno;
}

uint64_t __wl_rust_global_realloc_attempt(uint64_t address, uint64_t old_size, uint64_t alignment) {
    wl_rust_global_realloc_old_seq = 0;
    if (wl_direct_rust_heap > 0 && (uint32_t)(rust_alloc_sites & 0xffffffffU) != 0U) return 0;
    if (!address || !old_size || !valid_rust_layout(old_size, alignment) || wl_in_rust_alloc > 0 || !witness_thread_registered()) return 0;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    uint64_t live_thread = 0;
    uint64_t live_seq = 0;
    enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
    int found = live_alloc_peek_any(address, 1, &live_thread, &live_seq, &live_domain, NULL, NULL);
    uint64_t self = witness_thread_id();
    uint64_t rseq = found ? live_seq : 0;
    uint64_t rthr = (found && live_thread != self) ? live_thread : 0;
    wl_rust_global_realloc_old_seq = found == 1 ? live_seq : 0;
    uint64_t sequence = 0;
    if (found) {
        sequence = witness_heap_free_attempt_layout("wl-wrap-heap-free", address, rseq, rthr, old_size, alignment,
            WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL, 0, WITNESS_REALLOC_ATTEMPT);
    }
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

void __wl_rust_global_realloc_result(uint64_t attempt_sequence, uint64_t old_address, uint64_t new_address,
                                     uint64_t new_size, uint64_t alignment) {
    uint64_t old_seq = wl_rust_global_realloc_old_seq;
    wl_rust_global_realloc_old_seq = 0;
    if (new_address) live_alloc_clear_range(new_address, new_size > 0U ? new_size : 1U);
    if (wl_direct_rust_heap > 0 && ((uint32_t)(rust_alloc_sites >> 32) != 0U || (uint32_t)(rust_alloc_sites & 0xffffffffU) != 0U)) {
        // Transition old_address to freed+bloom before __wl_rust_quarantine_dealloc holds it
        if (old_address && new_address && new_address != old_address) {
            (void)live_alloc_take_generation(old_address, wl_rust_realloc_old_seq);
        }
        return;
    }
    if (wl_in_rust_alloc > 0 || !witness_thread_registered()) {
        if (old_address && new_address && new_address != old_address) {
            (void)live_alloc_take_generation(old_address, old_seq);
        }
        return;
    }
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    if (attempt_sequence) {
        witness_heap_free_complete("wl-wrap-heap-free", attempt_sequence,
            (old_address && new_address) ? WITNESS_REALLOC_RELEASED : WITNESS_REALLOC_RETAINED);
    }
    if (old_address && new_address) {
        (void)live_alloc_take_generation(old_address, old_seq);
    }
    if (new_address && new_size && valid_rust_layout(new_size, alignment)) {
        live_alloc_clear_range(new_address, new_size);
        uint64_t sequence = witness_heap_allocate_layout("wl-wrap-heap-alloc", new_address, new_size, alignment,
            WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
        if (sequence && !transfer_lost) {
            live_alloc_insert_sized(new_address, new_size, witness_thread_id(), sequence, WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL);
        }
    }
    witness_probe_leave();
    errno = saved_errno;
}

uint64_t __wl_rust_global_dealloc_attempt(uint64_t address, uint64_t size, uint64_t alignment) {
    if (wl_direct_rust_heap > 0 && (uint32_t)(rust_alloc_sites & 0xffffffffU) != 0U) return 0;
    if (!address || !size || !valid_rust_layout(size, alignment) || wl_in_rust_alloc > 0 || !witness_thread_registered()) return 0;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return 0; }
    uint64_t live_thread = 0;
    uint64_t live_seq = 0;
    enum witness_heap_allocator live_domain = WITNESS_HEAP_ALLOCATOR_NONE;
    int found = live_alloc_take_inner(address, 1, &live_thread, &live_seq, &live_domain, NULL, NULL);
    uint64_t self = witness_thread_id();
    uint64_t rseq = found ? live_seq : 0;
    uint64_t rthr = (found && live_thread != self) ? live_thread : 0;
    uint64_t sequence = 0;
    if (found) {
        sequence = witness_heap_free_attempt_layout("wl-wrap-heap-free", address, rseq, rthr, size, alignment,
            WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL, 0, WITNESS_FREE_ATTEMPT);
    } else if (is_current_thread_stack_addr(address)) {
        sequence = witness_heap_non_heap_free_attempt("wl-wrap-heap-free", address, 1U, 1);
    }
    witness_probe_leave();
    errno = saved_errno;
    return sequence;
}

void __wl_rust_global_dealloc_complete(uint64_t attempt_sequence) {
    if (!attempt_sequence || !witness_thread_registered()) return;
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    witness_heap_free_complete("wl-wrap-heap-free", attempt_sequence, WITNESS_RELEASE_OBSERVED);
    witness_probe_leave();
    errno = saved_errno;
}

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
