#define _GNU_SOURCE
#include "witness-events-internal.h"
#include "transport.h"

#include <limits.h>
#include <stdatomic.h>
#include <time.h>

// Each thread owns its event sequence and scope stack
#define WITNESS_STACK_LIMIT 32
#define WITNESS_RECORD_LIMIT 1024
_Static_assert(WITNESS_RECORD_LIMIT <= PIPE_BUF, "Recorder records must fit an atomic pipe write");
static _Thread_local uint64_t next_scope;
static _Thread_local uint64_t scopes[WITNESS_STACK_LIMIT];
static _Thread_local unsigned depth;
static _Thread_local uint64_t omitted_depth;
static _Atomic uint64_t witness_scope_dropped;

static const char *kind_name(enum witness_kind kind) {
    switch (kind) {
        case WITNESS_THREAD_START: return "threadstart";
        case WITNESS_THREAD_END: return "threadend";
        case WITNESS_SCOPE_ENTER: return "scopeenter";
        case WITNESS_SCOPE_EXIT: return "scopeexit";
        case WITNESS_SCOPE_ABORT: return "scopeabort";
        case WITNESS_READ: return "valueread";
        case WITNESS_WRITE: return "valuewrite";
        case WITNESS_BARRIER_ARRIVE: return "barrierarrive";
        case WITNESS_BARRIER_LEAVE: return "barrierleave";
        case WITNESS_JOIN: return "joincomplete";
        case WITNESS_CHECK: return "check";
        case WITNESS_STATUS: return "status";
        case WITNESS_POINTER_VALUE: return "pointervalue";
        case WITNESS_COMPARE_EXCHANGE: return "atomiccompareexchange";
        case WITNESS_ATOMIC_RMW: return "atomicrmw";
        case WITNESS_BARRIER_INIT: return "barrierinit";
        case WITNESS_BARRIER_DESTROY: return "barrierdestroy";
        case WITNESS_COMPARISON: return "comparison";
        case WITNESS_ATOMIC_FENCE: return "atomicfence";
        case WITNESS_CALLSITE: return "callsite";
        case WITNESS_HEAP_ALLOCATE: return "heapallocate";
        case WITNESS_HEAP_FREE_ATTEMPT: return "heapfreeattempt";
        case WITNESS_HEAP_FREE_COMPLETE: return "heapfreecomplete";
        case WITNESS_HEAP_ACCESS: return "heapaccess";
        case WITNESS_PROVENANCE: return "provenance";
    }
    return NULL;
}

static const char *order_name(unsigned order) {
    switch (order) {
        case 0: return "relaxed";
        case 1: return "acquire";
        case 2: return "release";
        case 3: return "acq-rel";
        case 4: return "seq-cst";
        default: return NULL;
    }
}

// Bounded stack-buffer builder avoids snprintf overhead on every probe event
struct record_buf {
    char *data;
    size_t len;
    size_t cap;
    int overflow;
};

static void buf_char(struct record_buf *buf, char ch) {
    if (buf->overflow || buf->len >= buf->cap) { buf->overflow = 1; return; }
    buf->data[buf->len++] = ch;
}

static void buf_str(struct record_buf *buf, const char *text) {
    if (buf->overflow) return;
    while (*text != '\0') {
        if (buf->len >= buf->cap) { buf->overflow = 1; return; }
        buf->data[buf->len++] = *text++;
    }
}

static void buf_u64(struct record_buf *buf, uint64_t value) {
    if (buf->overflow) return;
    char digits[24];
    size_t count = 0;
    do {
        digits[count++] = (char)('0' + (value % 10U));
        value /= 10U;
    } while (value != 0U);
    if (buf->len + count > buf->cap) { buf->overflow = 1; return; }
    while (count > 0) buf->data[buf->len++] = digits[--count];
}

static void buf_i64(struct record_buf *buf, int64_t value) {
    uint64_t magnitude;
    if (value < 0) {
        buf_char(buf, '-');
        magnitude = (uint64_t)(-(value + 1)) + 1U;
    } else {
        magnitude = (uint64_t)value;
    }
    buf_u64(buf, magnitude);
}

static void buf_qstr(struct record_buf *buf, const char *prefix, const char *value) {
    buf_str(buf, prefix);
    buf_char(buf, '"');
    buf_str(buf, value);
    buf_char(buf, '"');
}

static void buf_qu64(struct record_buf *buf, const char *prefix, uint64_t value) {
    buf_str(buf, prefix);
    buf_char(buf, '"');
    buf_u64(buf, value);
    buf_char(buf, '"');
}

static void buf_bool(struct record_buf *buf, const char *prefix, unsigned flag) {
    buf_str(buf, prefix);
    buf_str(buf, flag ? "true" : "false");
}

static int provenance_reference_valid(struct witness_provenance_reference reference) {
    return reference.thread && reference.sequence;
}

static int provenance_range_valid(struct witness_provenance_range range) {
    return provenance_reference_valid(range.storage) && range.address && range.size && range.address >= range.offset &&
        range.size - 1 <= UINT64_MAX - range.address && range.size - 1 <= UINT64_MAX - range.offset;
}

static int provenance_valid(const struct provenance_observation *observation) {
    if (!observation) return 0;
    switch (observation->phase) {
        case PROVENANCE_STORAGE_BEGIN:
            return observation->address && observation->size && observation->size - 1 <= UINT64_MAX - observation->address;
        case PROVENANCE_STORAGE_END: return provenance_reference_valid(observation->storage);
        case PROVENANCE_ATTEMPT: {
            const struct witness_provenance_attempt *attempt = observation->attempt;
            if (!attempt || (unsigned)attempt->operation > WITNESS_PROVENANCE_CLOBBER ||
                (unsigned)attempt->atomicity > WITNESS_PROVENANCE_ATOMICITY_UNKNOWN ||
                !provenance_range_valid(attempt->storage) ||
                (attempt->operation == WITNESS_PROVENANCE_COPY &&
                    (!provenance_range_valid(attempt->source) || attempt->source.size != attempt->storage.size))) return 0;
            const struct witness_provenance_origin *origin = &attempt->origin;
            if ((unsigned)origin->kind > WITNESS_PROVENANCE_LOAD_ORIGIN) return 0;
            if (origin->kind == WITNESS_PROVENANCE_ALLOCATION || origin->kind == WITNESS_PROVENANCE_LOAD_ORIGIN) {
                if (!provenance_reference_valid(origin->root)) return 0;
                if (origin->kind == WITNESS_PROVENANCE_ALLOCATION &&
                    origin->domain != WITNESS_PROVENANCE_C_MALLOC && origin->domain != WITNESS_PROVENANCE_RUST_GLOBAL) return 0;
            }
            return 1;
        }
        case PROVENANCE_EFFECT: return observation->attempt_sequence && (observation->has_bits == 0 || observation->has_bits == 1);
        case PROVENANCE_COMPLETION:
        case PROVENANCE_ERROR: return observation->attempt_sequence != 0;
    }
    return 0;
}

static void provenance_reference(struct record_buf *buf, struct witness_provenance_reference reference) {
    buf_qu64(buf, "{\"thread\":", reference.thread);
    buf_qu64(buf, ",\"sequence\":", reference.sequence);
    buf_char(buf, '}');
}

static void provenance_range(struct record_buf *buf, struct witness_provenance_range range) {
    buf_qu64(buf, "{\"thread\":", range.storage.thread);
    buf_qu64(buf, ",\"sequence\":", range.storage.sequence);
    buf_qu64(buf, ",\"address\":", range.address);
    buf_qu64(buf, ",\"offset\":", range.offset);
    buf_qu64(buf, ",\"size\":", range.size);
    buf_char(buf, '}');
}

static void provenance_write(struct record_buf *buf, const struct provenance_observation *item) {
    static const char *const phases[] = {"storage-begin", "storage-end", "attempt", "effect", "completion", "error"};
    static const char *const operations[] = {"load", "store", "copy", "clobber"};
    static const char *const atomicity[] = {"non-atomic", "atomic", "unknown"};
    static const char *const origins[] = {"unknown", "null", "allocation", "load"};
    buf_qstr(buf, ",\"provenance\":{\"version\":1,\"phase\":", phases[item->phase]);
    if (item->phase == PROVENANCE_STORAGE_BEGIN) {
        buf_qu64(buf, ",\"address\":", item->address);
        buf_qu64(buf, ",\"size\":", item->size);
    } else if (item->phase == PROVENANCE_STORAGE_END) {
        buf_str(buf, ",\"storage\":");
        provenance_reference(buf, item->storage);
    } else if (item->phase == PROVENANCE_ATTEMPT) {
        const struct witness_provenance_attempt *attempt = item->attempt;
        buf_qstr(buf, ",\"operation\":", operations[attempt->operation]);
        buf_str(buf, ",\"storage\":");
        provenance_range(buf, attempt->storage);
        if (attempt->operation == WITNESS_PROVENANCE_COPY) {
            buf_str(buf, ",\"source\":");
            provenance_range(buf, attempt->source);
        }
        buf_qstr(buf, ",\"origin\":{\"kind\":", origins[attempt->origin.kind]);
        if (attempt->origin.kind == WITNESS_PROVENANCE_ALLOCATION || attempt->origin.kind == WITNESS_PROVENANCE_LOAD_ORIGIN) {
            if (attempt->origin.kind == WITNESS_PROVENANCE_ALLOCATION) buf_qstr(buf, ",\"domain\":",
                attempt->origin.domain == WITNESS_PROVENANCE_C_MALLOC ? "c-malloc" : "rust-global");
            buf_qu64(buf, ",\"thread\":", attempt->origin.root.thread);
            buf_qu64(buf, ",\"sequence\":", attempt->origin.root.sequence);
            buf_str(buf, ",\"offset\":\"");
            buf_i64(buf, attempt->origin.offset);
            buf_char(buf, '"');
        }
        buf_char(buf, '}');
        buf_qstr(buf, ",\"atomicity\":", atomicity[attempt->atomicity]);
    } else {
        buf_qu64(buf, ",\"attemptSequence\":", item->attempt_sequence);
        if (item->phase == PROVENANCE_EFFECT && item->has_bits) buf_qu64(buf, ",\"bits\":", item->bits);
        if (item->phase == PROVENANCE_ERROR) {
            buf_str(buf, ",\"code\":\"");
            buf_i64(buf, item->code);
            buf_char(buf, '"');
        }
    }
    buf_char(buf, '}');
}

uint64_t witness_events_record_inner(enum witness_kind kind, const char *site, uint64_t value, uint64_t extra,
                         const struct compare_exchange *compare, const struct atomic_rmw *rmw,
                         const struct barrier_observation *barrier, const struct comparison_observation *comparison,
                         const struct heap_observation *heap, const struct provenance_observation *provenance) {
    if (witness_events_sequence == UINT64_MAX) {
        atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
        return 0;
    }
    // Reserve a position even when the record cannot be written
    uint64_t event_sequence = ++witness_events_sequence;
    uint64_t parent = omitted_depth ? 0 : (depth ? scopes[depth - 1] : 0);
    uint64_t current = parent;
    if (kind == WITNESS_SCOPE_ENTER) {
        if (omitted_depth || depth == WITNESS_STACK_LIMIT || next_scope == UINT64_MAX) {
            if (omitted_depth != UINT64_MAX) ++omitted_depth;
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
            atomic_fetch_add_explicit(&witness_scope_dropped, 1, memory_order_relaxed);
            return 0;
        }
        current = scopes[depth++] = ++next_scope;
    } else if (kind == WITNESS_SCOPE_EXIT || kind == WITNESS_SCOPE_ABORT) {
        if (omitted_depth) {
            // Saturation keeps context unknown instead of popping a real frame
            if (omitted_depth != UINT64_MAX) --omitted_depth;
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
            atomic_fetch_add_explicit(&witness_scope_dropped, 1, memory_order_relaxed);
            return 0;
        }
        if (!depth) {
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
            return 0;
        }
        --depth;
    }
    const char *name = kind_name(kind);
    if (name == NULL || !witness_events_valid_site(site)) {
        atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
        return 0;
    }
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) {
        atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
        return 0;
    }
    uint64_t nanos = (uint64_t)now.tv_sec * UINT64_C(1000000000) + (uint64_t)now.tv_nsec;
    if (kind == WITNESS_STATUS) value = atomic_load_explicit(&witness_events_dropped, memory_order_relaxed);
    // Validate optional sub-records before advancing the per-thread observation order
    const char *compare_success_order = NULL;
    const char *compare_failure_order = NULL;
    if (compare) {
        compare_success_order = order_name(compare->success_order);
        compare_failure_order = order_name(compare->failure_order);
        if (!compare_success_order || !compare_failure_order || compare->success > 1 || compare->weak > 1) {
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
            return 0;
        }
    }
    const char *rmw_order = NULL;
    const char *rmw_operation = NULL;
    if (rmw) {
        rmw_order = order_name(rmw->order);
        rmw_operation = rmw->operation == 0 ? "exchange" : rmw->operation == 1 ? "fetch-add" : rmw->operation == 2 ? "fetch-or" : NULL;
        if (!rmw_order || !rmw_operation) {
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
            return 0;
        }
    }
    static const char *const predicates[] = {"eq", "ne", "ult", "ule", "ugt", "uge", "slt", "sle", "sgt", "sge"};
    if (comparison) {
        if (comparison->predicate >= sizeof(predicates) / sizeof(predicates[0]) || comparison->result > 1 ||
            (comparison->width != 1 && comparison->width != 2 && comparison->width != 4 && comparison->width != 8)) {
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
            return 0;
        }
    }
    if ((kind == WITNESS_PROVENANCE) != (provenance != NULL) || (provenance && !provenance_valid(provenance))) {
        atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
        return 0;
    }
    static const char *const realloc_reasons[] = {NULL, "zero-size", "unknown-provenance", "unsupported-allocator"};
    const char *heap_mode = NULL;
    if (heap) {
        if (kind == WITNESS_HEAP_FREE_ATTEMPT &&
            (heap->realloc_reason >= sizeof(realloc_reasons) / sizeof(realloc_reasons[0]) ||
             heap->non_heap_provenance > 2 ||
             (heap->non_heap_provenance && (heap->allocation_sequence || heap->allocation_thread ||
                                            heap->operation != WITNESS_FREE_ATTEMPT || heap->realloc_reason || !heap->address)))) {
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
            return 0;
        }
        if (kind == WITNESS_HEAP_ACCESS) {
            heap_mode = heap->mode == 0 ? "read" : heap->mode == 1 ? "write" : heap->mode == 2 ? "read-write" : NULL;
            if (!heap_mode || (heap->width != 1 && heap->width != 2 && heap->width != 4 && heap->width != 8)) {
                atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
                return 0;
            }
        }
    }
    uint64_t process = witness_transport_owner_id();
    uint64_t thread = witness_transport_thread_id();
    uint64_t order = witness_events_next_observation_order();
    char record[WITNESS_RECORD_LIMIT];
    struct record_buf buf = { .data = record, .len = 0, .cap = sizeof(record), .overflow = 0 };
    buf_qstr(&buf, "{\"kind\":", name);
    buf_qstr(&buf, ",\"site\":", site);
    buf_qu64(&buf, ",\"pid\":", process);
    buf_qu64(&buf, ",\"tid\":", thread);
    buf_qu64(&buf, ",\"seq\":", event_sequence);
    buf_qu64(&buf, ",\"ns\":", nanos);
    buf_qu64(&buf, ",\"scope\":", current);
    buf_qu64(&buf, ",\"parent\":", parent);
    buf_qu64(&buf, ",\"value\":", value);
    buf_qu64(&buf, ",\"extra\":", extra);
    buf_qu64(&buf, ",\"observationOrder\":", order);
    if (provenance) provenance_write(&buf, provenance);
    if (compare) {
        buf_qu64(&buf, ",\"atomic\":{\"expectedBefore\":", compare->expected);
        buf_qu64(&buf, ",\"desired\":", compare->desired);
        buf_bool(&buf, ",\"success\":", compare->success);
        buf_bool(&buf, ",\"weak\":", compare->weak);
        buf_qstr(&buf, ",\"successOrder\":", compare_success_order);
        buf_qstr(&buf, ",\"failureOrder\":", compare_failure_order);
        buf_char(&buf, '}');
    }
    if (rmw) {
        buf_qstr(&buf, ",\"rmw\":{\"operation\":", rmw_operation);
        buf_qu64(&buf, ",\"operand\":", rmw->operand);
        buf_qu64(&buf, ",\"result\":", rmw->result);
        buf_qstr(&buf, ",\"order\":", rmw_order);
        buf_char(&buf, '}');
    }
    if (barrier) {
        buf_qu64(&buf, ",\"barrier\":{\"address\":", (uint64_t)(uintptr_t)barrier->address);
        if (kind == WITNESS_BARRIER_INIT || (kind == WITNESS_BARRIER_ARRIVE && !barrier->lifetime && barrier->ordinal)) {
            buf_qu64(&buf, ",\"participants\":", (uint64_t)barrier->participants);
        } else {
            buf_str(&buf, ",\"participants\":null");
        }
        if (kind != WITNESS_BARRIER_ARRIVE) {
            buf_str(&buf, ",\"status\":\"");
            buf_i64(&buf, (int64_t)barrier->status);
            buf_char(&buf, '"');
        } else {
            buf_str(&buf, ",\"status\":null");
        }
        if (barrier->lifetime) buf_qu64(&buf, ",\"lifetime\":", barrier->lifetime);
        if (barrier->ordinal) buf_qu64(&buf, ",\"ordinal\":", barrier->ordinal);
        buf_char(&buf, '}');
    }
    if (comparison) {
        buf_qstr(&buf, ",\"comparison\":{\"predicate\":", predicates[comparison->predicate]);
        buf_qu64(&buf, ",\"left\":", comparison->left);
        buf_qu64(&buf, ",\"right\":", comparison->right);
        buf_str(&buf, ",\"widthBytes\":");
        buf_u64(&buf, (uint64_t)comparison->width);
        buf_bool(&buf, ",\"result\":", comparison->result);
        buf_char(&buf, '}');
    }
    if (heap) {
        const char *allocator = heap->allocator == WITNESS_HEAP_ALLOCATOR_C_MALLOC ? "\"c-malloc\""
            : heap->allocator == WITNESS_HEAP_ALLOCATOR_RUST_GLOBAL ? "\"rust-global\"" : "null";
        if (kind == WITNESS_HEAP_ALLOCATE) {
            buf_qu64(&buf, ",\"heap\":{\"address\":", heap->address);
            buf_qu64(&buf, ",\"size\":", heap->size);
            buf_str(&buf, ",\"allocator\":");
            buf_str(&buf, allocator);
            if (heap->layout_alignment) {
                buf_qu64(&buf, ",\"layout\":{\"size\":", heap->layout_size);
                buf_qu64(&buf, ",\"alignment\":", heap->layout_alignment);
                buf_char(&buf, '}');
            }
            buf_char(&buf, '}');
        } else if (kind == WITNESS_HEAP_FREE_ATTEMPT) {
            const char *reason = realloc_reasons[heap->realloc_reason];
            buf_qu64(&buf, ",\"heap\":{\"address\":", heap->address);
            buf_qu64(&buf, ",\"allocationSequence\":", heap->allocation_sequence);
            if (heap->allocation_thread) buf_qu64(&buf, ",\"allocationThread\":", heap->allocation_thread);
            buf_str(&buf, ",\"allocator\":");
            buf_str(&buf, allocator);
            if (heap->layout_alignment) {
                buf_qu64(&buf, ",\"layout\":{\"size\":", heap->layout_size);
                buf_qu64(&buf, ",\"alignment\":", heap->layout_alignment);
                buf_char(&buf, '}');
            }
            if (heap->non_heap_provenance == 1) buf_str(&buf, ",\"provenance\":\"stack\"");
            else if (heap->non_heap_provenance == 2) buf_str(&buf, ",\"provenance\":\"global\"");
            if (reason || heap->operation == WITNESS_REALLOC_ATTEMPT) buf_str(&buf, ",\"operation\":\"realloc\"");
            if (reason) buf_qstr(&buf, ",\"reason\":", reason);
            buf_char(&buf, '}');
        } else if (kind == WITNESS_HEAP_FREE_COMPLETE) {
            buf_qu64(&buf, ",\"heap\":{\"attemptSequence\":", heap->attempt_sequence);
            if (heap->release_outcome != WITNESS_RELEASE_OBSERVED) {
                buf_bool(&buf, ",\"released\":", heap->release_outcome == WITNESS_REALLOC_RELEASED);
            }
            buf_char(&buf, '}');
        } else if (kind == WITNESS_HEAP_ACCESS) {
            buf_qu64(&buf, ",\"heap\":{\"address\":", heap->address);
            buf_qu64(&buf, ",\"allocationSequence\":", heap->allocation_sequence);
            if (heap->allocation_thread) buf_qu64(&buf, ",\"allocationThread\":", heap->allocation_thread);
            buf_str(&buf, ",\"widthBytes\":");
            buf_u64(&buf, (uint64_t)heap->width);
            buf_qstr(&buf, ",\"mode\":", heap_mode);
            buf_qstr(&buf, ",\"atomicity\":", heap->atomic ? "atomic" : "non-atomic");
            buf_str(&buf, ",\"phase\":\"before\"}");
        } else {
            buf.overflow = 1;
        }
    }
    // Only the root thread's first observation carries this process receipt
    if (kind == WITNESS_THREAD_START && event_sequence == 1 && process == thread && witness_events_libc_thread_profile) {
        buf_str(&buf, ",\"libcThreadProvider\":\"glibc\"");
        if (witness_events_c_thread_custody_profile && order == 1) buf_str(&buf, ",\"cThreadCustodyProvider\":\"glibc\"");
#if defined(__GLIBC__) && defined(__x86_64__)
        if (order == 1 && witness_events_libc_provider_build_id[0]) buf_qstr(&buf, ",\"libcThreadProviderBuildId\":", witness_events_libc_provider_build_id);
#endif
    }
    if (kind == WITNESS_STATUS) {
        uint64_t scope_drops = atomic_load_explicit(&witness_scope_dropped, memory_order_relaxed);
        if (scope_drops > 0) buf_qu64(&buf, ",\"scopeDropped\":", scope_drops);
    }
    buf_str(&buf, "}\n");
    // The collector rejects damaged records if concurrent writes interleave
    int retained = 0;
    if (buf.overflow) {
        atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
    } else {
        if (witness_transport_write(WITNESS_CHANNEL_EVENTS, record, buf.len) != 0)
            atomic_fetch_add_explicit(&witness_events_dropped, 1, memory_order_relaxed);
        else retained = 1;
    }
    return retained ? event_sequence : 0;
}

