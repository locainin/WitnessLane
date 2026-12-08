// Record bounded loader events without calling the target runtime

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <link.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>

#if !defined(__linux__) || !defined(__x86_64__) || !defined(WL_LOADER_AUDIT_FD)
#error The loader auditor requires Linux x86-64 and an assigned channel descriptor
#endif

#ifndef WL_AUDIT_TEST_STOP
#define WL_AUDIT_TEST_STOP 0
#endif

enum { channel_version = 1, channel_limit = 8192, path_bytes = 456 };
enum { event_start = 1, event_open = 2, event_close = 3, event_preinit = 4, event_activity = 5, event_end = 6, event_search = 7 };
enum { path_truncated = 1 };

struct header {
    uint64_t magic;
    uint32_t version;
    uint32_t slot_bytes;
    uint32_t capacity;
    uint32_t reserved;
    uint64_t attempted;
    uint64_t lost;
    uint32_t active;
    uint32_t reserved2;
    unsigned char padding[16];
};

struct slot {
    uint64_t committed;
    uint64_t cookie;
    uint64_t base;
    int64_t namespace_id;
    uint32_t kind;
    uint32_t flags;
    uint32_t path_length;
    uint32_t detail;
    uint32_t pid;
    uint32_t tid;
    unsigned char path[path_bytes];
};

_Static_assert(sizeof(struct header) == 64, "loader audit header size");
_Static_assert(sizeof(struct slot) == 512, "loader audit slot size");
_Static_assert(offsetof(struct slot, path) == 56, "loader audit path offset");

static struct header *channel;
static uint32_t capacity;

// Raw syscalls avoid dynamic symbol binding while the loader is active
static long system_call(long number, long a, long b, long c, long d, long e, long f) {
#ifdef __CPPCHECK__
    return number ^ a ^ b ^ c ^ d ^ e ^ f;
#else
    register long r10 __asm__("r10") = d;
    register long r8 __asm__("r8") = e;
    register long r9 __asm__("r9") = f;
    long result;
    __asm__ volatile("syscall" : "=a"(result)
                     : "a"(number), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9)
                     : "rcx", "r11", "memory");
    return result;
#endif
}

// The test variants stop at a fixed point without using the target runtime
static void test_stop(unsigned int point) {
    if (WL_AUDIT_TEST_STOP != point) return;
    const long pid = system_call(SYS_getpid, 0, 0, 0, 0, 0, 0);
    (void)system_call(SYS_kill, pid, SIGKILL, 0, 0, 0, 0);
    (void)system_call(SYS_exit_group, 255, 0, 0, 0, 0, 0);
}

static void emit(uint32_t kind, uint64_t cookie, uint64_t base, int64_t namespace_id,
                 uint32_t detail, const char *path) {
    if (channel == NULL) return;
    uint64_t index = __atomic_load_n(&channel->attempted, __ATOMIC_RELAXED);
    do {
        if (index == UINT64_MAX) return;
    } while (!__atomic_compare_exchange_n(&channel->attempted, &index, index + 1, 1, __ATOMIC_RELAXED, __ATOMIC_RELAXED));
    if (kind == event_open) test_stop(2);
    if (index >= capacity) {
        __atomic_fetch_add(&channel->lost, 1, __ATOMIC_RELAXED);
        return;
    }
    struct slot *records = (struct slot *)((unsigned char *)channel + sizeof(*channel));
    struct slot *entry = &records[index];
    entry->cookie = cookie;
    entry->base = base;
    entry->namespace_id = namespace_id;
    entry->kind = kind;
    entry->flags = 0;
    entry->path_length = 0;
    entry->detail = detail;
    entry->pid = (uint32_t)system_call(SYS_getpid, 0, 0, 0, 0, 0, 0);
    entry->tid = (uint32_t)system_call(SYS_gettid, 0, 0, 0, 0, 0, 0);
    if (path != NULL) {
        while (entry->path_length < path_bytes && path[entry->path_length] != '\0') {
            entry->path[entry->path_length] = (unsigned char)path[entry->path_length];
            ++entry->path_length;
        }
        if (entry->path_length == path_bytes && path[path_bytes] != '\0') entry->flags |= path_truncated;
    }
    // A stopped writer leaves an uncommitted slot rather than a partial event
    __atomic_store_n(&entry->committed, index + 1, __ATOMIC_RELEASE);
}

unsigned int la_version(unsigned int supported) {
    if (supported < LAV_CURRENT) return 0;
    struct header original;
    struct stat metadata;
    const long seals = system_call(SYS_fcntl, WL_LOADER_AUDIT_FD, F_GET_SEALS, 0, 0, 0, 0);
    if (system_call(SYS_pread64, WL_LOADER_AUDIT_FD, (long)&original, sizeof(original), 0, 0, 0) != sizeof(original) ||
        system_call(SYS_fstat, WL_LOADER_AUDIT_FD, (long)&metadata, 0, 0, 0, 0) != 0 ||
        seals < 0 || (seals & (F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)) !=
            (F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL) || !S_ISREG(metadata.st_mode) ||
        original.magic != UINT64_C(0x315455414c57) || original.version != channel_version ||
        original.slot_bytes != sizeof(struct slot) || original.capacity == 0 || original.capacity > channel_limit ||
        original.reserved || original.reserved2 || original.attempted || original.lost || original.active ||
        metadata.st_size != (off_t)(sizeof(original) + (size_t)original.capacity * sizeof(struct slot))) return LAV_CURRENT;
    const size_t size = sizeof(original) + (size_t)original.capacity * sizeof(struct slot);
    const long address = system_call(SYS_mmap, 0, (long)size, PROT_READ | PROT_WRITE,
                                     MAP_SHARED, WL_LOADER_AUDIT_FD, 0);
    if (address == 0 || (unsigned long)address >= (unsigned long)-4095) return LAV_CURRENT;
    channel = (struct header *)address;
    if (channel->magic != original.magic || channel->version != original.version ||
        channel->slot_bytes != original.slot_bytes || channel->capacity != original.capacity ||
        channel->reserved || channel->reserved2 || channel->attempted || channel->lost || channel->active) {
        channel = NULL;
        (void)system_call(SYS_munmap, address, (long)size, 0, 0, 0, 0);
        return LAV_CURRENT;
    }
    capacity = original.capacity;
    // Only the fixed mapping remains visible to later loader callbacks
    if (system_call(SYS_close, WL_LOADER_AUDIT_FD, 0, 0, 0, 0, 0) != 0) {
        channel = NULL;
        (void)system_call(SYS_munmap, address, (long)size, 0, 0, 0, 0);
        return LAV_CURRENT;
    }
    __atomic_store_n(&channel->active, 1, __ATOMIC_RELEASE);
    emit(event_start, 0, 0, 0, supported, NULL);
    test_stop(1);
    return LAV_CURRENT;
}

unsigned int la_objopen(struct link_map *map, Lmid_t namespace_id, uintptr_t *cookie) {
    emit(event_open, (uint64_t)*cookie, (uint64_t)map->l_addr, namespace_id, 0, map->l_name);
    return 0;
}

char *la_objsearch(const char *name, uintptr_t *cookie, unsigned int flags) {
    emit(event_search, (uint64_t)*cookie, 0, 0, flags, name);
    return (char *)name;
}

unsigned int la_objclose(uintptr_t *cookie) {
    emit(event_close, (uint64_t)*cookie, 0, 0, 0, NULL);
    return 0;
}

#ifdef WL_AUDIT_CONTROL_FD
static int control_wait(struct pollfd *wait) {
    for (;;) {
        long ready = system_call(SYS_poll, (long)wait, 1, 5000, 0, 0, 0);
        if (ready == -EINTR) continue;
        return ready == 1;
    }
}

static int control_read_exact(unsigned char *buffer, size_t size) {
    size_t done = 0;
    struct pollfd wait = { .fd = WL_AUDIT_CONTROL_FD, .events = POLLIN };
    while (done < size) {
        if (!control_wait(&wait)) return 0;
        long count = system_call(SYS_read, WL_AUDIT_CONTROL_FD, (long)(buffer + done), (long)(size - done), 0, 0, 0);
        if (count == -EINTR) continue;
        if (count <= 0) return 0;
        done += (size_t)count;
    }
    return 1;
}

static int control_write_exact(const unsigned char *buffer, size_t size) {
    size_t done = 0;
    while (done < size) {
        long count = system_call(SYS_write, WL_AUDIT_CONTROL_FD, (long)(buffer + done), (long)(size - done), 0, 0, 0);
        if (count == -EINTR) continue;
        if (count <= 0) return 0;
        done += (size_t)count;
    }
    return 1;
}
#endif

void la_preinit(uintptr_t *cookie) {
    test_stop(3);
    emit(event_preinit, (uint64_t)*cookie, 0, 0, 0, NULL);
#ifdef WL_AUDIT_CONTROL_FD
    if (channel != NULL) {
        struct handshake {
            uint64_t magic;
            unsigned char run_id[16];
            uint32_t pid;
            uint32_t tid;
        } message = { .magic = UINT64_C(0x314b4341484c57) };
        unsigned char release = 0;
        // Bound both waits without changing any target timer
        if (!control_read_exact(message.run_id, sizeof(message.run_id)))
            (void)system_call(SYS_exit_group, 125, 0, 0, 0, 0, 0);
        message.pid = (uint32_t)system_call(SYS_getpid, 0, 0, 0, 0, 0, 0);
        message.tid = (uint32_t)system_call(SYS_gettid, 0, 0, 0, 0, 0, 0);
        if (!control_write_exact((const unsigned char *)&message, sizeof(message)) ||
            !control_read_exact(&release, 1) || release != 1)
            (void)system_call(SYS_exit_group, 125, 0, 0, 0, 0, 0);
        (void)system_call(SYS_close, WL_AUDIT_CONTROL_FD, 0, 0, 0, 0, 0);
    }
#endif
    test_stop(4);
}

void la_activity(uintptr_t *cookie, unsigned int activity) {
    emit(event_activity, (uint64_t)*cookie, 0, 0, activity, NULL);
}

__attribute__((destructor)) static void end(void) {
    emit(event_end, 0, 0, 0, 0, NULL);
}
