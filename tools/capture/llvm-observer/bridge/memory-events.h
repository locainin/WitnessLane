// Runtime UAF overlap detection and compiler-inserted memory/control event probes

static void check_runtime_uaf(const char *site, uint64_t address, uint32_t width, uint32_t mode) {
    if (!address || !width) return;
    if (wl_last_heap_access_addr == address) {
        wl_last_heap_access_addr = 0;
        return;
    }
    wl_last_heap_access_addr = 0;
    // Clear any munmap'd large heap shadow entry whose VA range Linux reused for this thread's stack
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

void __wl_record_memrange(uint32_t kind, uint32_t id8, uint32_t id1, uint64_t address, uint64_t length) {
    if (!length) return;
    int saved_errno = errno;
    if (!address || !witness_probe_enter()) { errno = saved_errno; return; }
    // Reject address + length overflow explicitly rather than wrapping or silently dropping
    if (length > UINT64_MAX - address) {
        witness_record_dropped();
        witness_probe_leave();
        errno = saved_errno;
        return;
    }
    uint32_t clamped = length > 4096U ? 4096U : (uint32_t)length;
    if (length > 4096U) witness_record_dropped();
    const enum witness_kind ev_kind = kind == 4 ? WITNESS_READ : WITNESS_WRITE;
    const char *operation = kind == 4 ? "read" : "write";
    char site[64];
    if (clamped < 8U) {
        char lang = id1 >= 2000000 ? 'r' : 'c';
        if (id1 && format_site(site, sizeof(site), lang, operation, "addr", "1", id1)) {
            for (uint32_t off = 0U; off < clamped; ++off) {
                witness_event(ev_kind, site, 0, address + off);
            }
            check_runtime_uaf(site, address, clamped, kind == 4 ? 0U : 1U);
        } else {
            witness_record_dropped();
        }
    } else {
        char lang = id8 >= 2000000 ? 'r' : 'c';
        if (id8 && format_site(site, sizeof(site), lang, operation, "addr", "8", id8)) {
            for (uint32_t off = 0U; off + 8U <= clamped; off += 8U) {
                witness_event(ev_kind, site, 0, address + off);
            }
            if ((clamped & 7U) != 0U) {
                witness_event(ev_kind, site, 0, address + (clamped - 8U));
            }
            check_runtime_uaf(site, address, clamped, kind == 4 ? 0U : 1U);
        } else {
            witness_record_dropped();
        }
    }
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

// Addressless observations use the compiler site to bind their static metadata
static void record_marker(uint32_t id, const char *name, enum witness_kind kind) {
    int saved_errno = errno;
    if (!witness_probe_enter()) { errno = saved_errno; return; }
    char site[64];
    char lang = id >= 2000000 ? 'r' : 'c';
    if (format_site(site, sizeof(site), lang, name, NULL, NULL, id)) {
        witness_event(kind, site, 0, 0);
    } else witness_record_dropped();
    witness_probe_leave();
    errno = saved_errno;
}

void __wl_record_fence(uint32_t id) {
    record_marker(id, "fence", WITNESS_ATOMIC_FENCE);
}

void __wl_record_callsite(uint32_t id) {
    record_marker(id, "callsite", WITNESS_CALLSITE);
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
