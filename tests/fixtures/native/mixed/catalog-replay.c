/*
 * Capture: wl catalog_replay.c
 * Ordered control: wl catalog_replay.c --env WL_CATALOG_ORDERED=1
 * Native build: cc -std=c11 -O0 -g -pthread catalog_replay.c -o catalog_replay
 */

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#define IMPORTED_STAMP UINT32_C(0x1b2e005d)
#define CHECKPOINT_STAMP UINT32_C(0x3cf1005d)
#define SCHEMA_MASK UINT32_C(0xff)
#define EXPECTED_SCHEMA UINT32_C(0x5d)

static uint32_t catalog_stamp;

/* Keep the storage sites shared even in an optimized build. */
static __attribute__((noinline)) uint32_t inspect_stamp(void)
{
    return catalog_stamp;
}

static __attribute__((noinline)) void publish_stamp(uint32_t stamp)
{
    catalog_stamp = stamp;
}

static void *import_catalog(void *unused)
{
    (void)unused;
    publish_stamp(IMPORTED_STAMP);
    return NULL;
}

static void *check_import(void *unused)
{
    (void)unused;
    if (inspect_stamp() != IMPORTED_STAMP) {
        abort();
    }
    return NULL;
}

static void *flush_checkpoint(void *unused)
{
    (void)unused;
    publish_stamp(CHECKPOINT_STAMP);
    return NULL;
}

static void *recover_catalog(void *unused)
{
    (void)unused;
    pthread_t inspection;
    pthread_t flush;

    if (pthread_create(&inspection, NULL, check_import, NULL) != 0) {
        abort();
    }
    if (pthread_join(inspection, NULL) != 0) {
        abort();
    }
    if (pthread_create(&flush, NULL, flush_checkpoint, NULL) != 0) {
        abort();
    }
    if (pthread_join(flush, NULL) != 0) {
        abort();
    }
    return NULL;
}

static void *check_manifest(void *unused)
{
    (void)unused;
    if ((inspect_stamp() & SCHEMA_MASK) != EXPECTED_SCHEMA) {
        abort();
    }
    return NULL;
}

static void *refresh_index(void *unused)
{
    (void)unused;
    pthread_t manifest;
    if (pthread_create(&manifest, NULL, check_manifest, NULL) != 0) {
        abort();
    }
    if (pthread_join(manifest, NULL) != 0) {
        abort();
    }
    return NULL;
}

static void *confirm_receipt(void *unused)
{
    (void)unused;
    if (inspect_stamp() != CHECKPOINT_STAMP) {
        abort();
    }
    return NULL;
}

int main(void)
{
    const char *mode = getenv("WL_CATALOG_ORDERED");
    const int ordered = mode != NULL && mode[0] == '1' && mode[1] == '\0';
    pthread_t imported;
    pthread_t recovery;
    pthread_t index;
    pthread_t receipt;

    if (pthread_create(&imported, NULL, import_catalog, NULL) != 0) {
        abort();
    }
    if (pthread_join(imported, NULL) != 0) {
        abort();
    }
    if (pthread_create(&recovery, NULL, recover_catalog, NULL) != 0) {
        abort();
    }

    if (ordered) {
        if (pthread_join(recovery, NULL) != 0) {
            abort();
        }
    }

    if (pthread_create(&index, NULL, refresh_index, NULL) != 0) {
        abort();
    }

    if (!ordered) {
        if (pthread_join(recovery, NULL) != 0) {
            abort();
        }
    }

    if (pthread_create(&receipt, NULL, confirm_receipt, NULL) != 0) {
        abort();
    }
    if (pthread_join(index, NULL) != 0) {
        abort();
    }
    if (pthread_join(receipt, NULL) != 0) {
        abort();
    }

    puts("catalog replay complete");
    return EXIT_SUCCESS;
}

