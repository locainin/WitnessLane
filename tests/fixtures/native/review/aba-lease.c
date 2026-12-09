// aba-lease.c
// Build: cc -std=c11 -O0 -g -pthread -Wall -Wextra -Wpedantic -Werror aba-lease.c -o aba-lease
// Run:   ./aba-lease
// Check: WL_SAFE_MODE=1 ./aba-lease

#define _POSIX_C_SOURCE 200809L

#include <inttypes.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#define EPOCH_WIDTH 16U
#define EPOCH_MASK ((UINT64_C(1) << EPOCH_WIDTH) - UINT64_C(1))
#define RENEWALS (UINT32_C(1) << EPOCH_WIDTH)
#define LEASE_ACTIVE UINT64_C(1)

typedef struct {
    _Atomic uint64_t state;
    _Atomic uint64_t last_issued;
    _Atomic unsigned stage;
    _Atomic int cancellation_accepted;
    int full_width_epoch;
} LeaseRegistry;

// Returns the predicate for an ordinary native build
static inline int witnesslane_check(const char *name, int value) {
    (void)name;
    return value;
}

static void check_thread(int error, const char *operation) {
    if (error != 0) {
        (void)fprintf(stderr, "%s: pthread error %d\n", operation, error);
        exit(EXIT_FAILURE);
    }
}

static uint64_t make_token(uint64_t serial, int full_width_epoch) {
    uint64_t epoch = serial;
    if (full_width_epoch == 0) {
        epoch &= EPOCH_MASK;
    }
    return (epoch << 1U) | LEASE_ACTIVE;
}

static int transition(LeaseRegistry *registry,
                      uint64_t expected,
                      uint64_t desired) {
    return atomic_compare_exchange_strong_explicit(
        &registry->state,
        &expected,
        desired,
        memory_order_acq_rel,
        memory_order_acquire
    );
}

static uint64_t acquire_snapshot(const LeaseRegistry *registry) {
    return atomic_load_explicit(&registry->state, memory_order_acquire);
}

static void wait_for_stage(const LeaseRegistry *registry, unsigned minimum) {
    while (atomic_load_explicit(&registry->stage, memory_order_acquire)
           < minimum) {
        (void)sched_yield();
    }
}

static void record_stage(LeaseRegistry *registry, unsigned stage) {
    atomic_store_explicit(&registry->stage, stage, memory_order_release);
}

static int registry_renew(LeaseRegistry *registry) {
    const uint64_t previous = acquire_snapshot(registry);
    if ((previous & LEASE_ACTIVE) == 0U) {
        return 0;
    }

    if (transition(registry, previous, previous & ~LEASE_ACTIVE) == 0) {
        return 0;
    }

    const uint64_t serial = atomic_fetch_add_explicit(
        &registry->last_issued, UINT64_C(1), memory_order_acq_rel
    ) + UINT64_C(1);

    return transition(
        registry,
        previous & ~LEASE_ACTIVE,
        make_token(serial, registry->full_width_epoch)
    );
}

static void *reissue_worker(void *context) {
    LeaseRegistry *const registry = context;

    wait_for_stage(registry, 1U);

    for (uint32_t i = 0U; i < RENEWALS; ++i) {
        if (registry_renew(registry) == 0) {
            (void)fputs("lease renewal failed\n", stderr);
            abort();
        }
    }

    record_stage(registry, 2U);
    return NULL;
}

static void *cleanup_worker(void *context) {
    LeaseRegistry *const registry = context;

    const uint64_t cached_token = acquire_snapshot(registry);
    record_stage(registry, 1U);

    wait_for_stage(registry, 2U);

    const int accepted = transition(
        registry, cached_token, cached_token & ~LEASE_ACTIVE
    );

    atomic_store_explicit(
        &registry->cancellation_accepted, accepted, memory_order_release
    );
    return NULL;
}

int main(void) {
    const char *const mode = getenv("WL_SAFE_MODE");
    const int safe_mode = mode != NULL && mode[0] == '1' && mode[1] == '\0';

    LeaseRegistry registry = {
        .state = ATOMIC_VAR_INIT(UINT64_C(3)),
        .last_issued = ATOMIC_VAR_INIT(UINT64_C(1)),
        .stage = ATOMIC_VAR_INIT(0U),
        .cancellation_accepted = ATOMIC_VAR_INIT(0),
        .full_width_epoch = safe_mode
    };

    pthread_t maintenance;
    pthread_t cleanup;

    check_thread(
        pthread_create(&cleanup, NULL, cleanup_worker, &registry),
        "pthread_create cleanup"
    );
    check_thread(
        pthread_create(&maintenance, NULL, reissue_worker, &registry),
        "pthread_create maintenance"
    );

    check_thread(pthread_join(maintenance, NULL), "pthread_join maintenance");
    check_thread(pthread_join(cleanup, NULL), "pthread_join cleanup");

    const uint64_t last_issued = atomic_load_explicit(
        &registry.last_issued, memory_order_acquire
    );
    const uint64_t final_state = acquire_snapshot(&registry);
    const int accepted = atomic_load_explicit(
        &registry.cancellation_accepted, memory_order_acquire
    );
    const int live = (final_state & LEASE_ACTIVE) != 0U;
    const int invariant_ok = witnesslane_check(
        "stale cancellation leaves current lease active",
        live != 0 && accepted == 0
    );

    (void)printf(
        "mode=%s renewals=%" PRIu32 " last_issued=%" PRIu64 "\n"
        "delayed_cancel=%s current_lease=%s\n"
        "ownership_invariant=%s\n",
        safe_mode != 0 ? "safe" : "compat",
        RENEWALS,
        last_issued,
        accepted != 0 ? "ACCEPTED" : "REJECTED",
        live != 0 ? "ACTIVE" : "REVOKED",
        invariant_ok != 0 ? "PASS" : "FAIL"
    );

    return EXIT_SUCCESS;
}
