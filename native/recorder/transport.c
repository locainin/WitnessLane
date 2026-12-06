// Maps the capture channels before application initialization
// Publishes complete records in independently reserved slots

#define _GNU_SOURCE
#include "transport.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__) || defined(__ILP32__)
#error "The recorder transport requires the Linux x86-64 syscall ABI"
#endif

#define HEADER_BYTES 64U
#define SLOT_BYTES 1032U
#define SLOT_PAYLOAD 1024U
#define MAX_SLOTS 130000U

struct shared_header {
    char magic[8];
    unsigned char token[16];
    uint32_t capacity;
    uint32_t slot_bytes;
    _Atomic uint32_t reserved;
    _Atomic uint32_t loss;
    _Atomic uint32_t ready;
    // Version 2 publishes a process-boundary marker before either loss flag
    _Atomic uint32_t boundary;
    unsigned char padding[16];
};

struct shared_slot {
    _Atomic uint32_t committed;
    uint32_t length;
    char payload[SLOT_PAYLOAD];
};

_Static_assert(sizeof(struct shared_header) == HEADER_BYTES, "recorder header layout");
_Static_assert(offsetof(struct shared_header, boundary) == 44, "recorder boundary offset");
_Static_assert(sizeof(struct shared_slot) == SLOT_BYTES, "recorder slot layout");
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "recorder counters must be lock-free");

static struct shared_header *channels[2];
static uint32_t capacities[2];
static uint64_t owner_id;
static const volatile uint32_t *owner_sentinel;
static _Atomic int loader_injected;
// Zero is deliberately unusable until bootstrap selects a transport
static int transport_mode;
#if defined(WITNESS_TRANSPORT_TEST_LEGACY) || defined(WITNESS_TRANSPORT_TEST_DSO)
static _Atomic int legacy_lost;
#endif

// Bypass application-defined libc functions during the earliest startup hook
#if defined(__CPPCHECK__)
// The checker treats this call as opaque because it cannot read register constraints
static long kernel_call(long number, unsigned long first, unsigned long second, unsigned long third,
                        unsigned long fourth, unsigned long fifth, unsigned long sixth);
#else
static long kernel_call(long number, unsigned long first, unsigned long second, unsigned long third,
                        unsigned long fourth, unsigned long fifth, unsigned long sixth) {
    register unsigned long arg4 __asm__("r10") = fourth;
    register unsigned long arg5 __asm__("r8") = fifth;
    register unsigned long arg6 __asm__("r9") = sixth;
    long result;
    __asm__ __volatile__("syscall" : "=a"(result)
        : "a"(number), "D"(first), "S"(second), "d"(third), "r"(arg4), "r"(arg5), "r"(arg6)
        : "rcx", "r11", "memory", "cc");
    return result;
}
#endif

uint64_t witness_transport_process_id(void) {
    // Linux supplies the current process ID without touching inherited libc state
    return (uint64_t)kernel_call(SYS_getpid, 0, 0, 0, 0, 0, 0);
}

uint64_t witness_transport_thread_id(void) {
    // Kernel thread IDs are independent of an application's syscall interposer
    return (uint64_t)kernel_call(SYS_gettid, 0, 0, 0, 0, 0, 0);
}

uint64_t witness_transport_owner_id(void) {
    return owner_id;
}

int witness_transport_is_owner(void) {
    // Shared-VM children retain the sentinel, so the kernel PID must also match
    // An already-reserved slot still needs the process-boundary checks
    return owner_id != 0 && (!owner_sentinel || *owner_sentinel == 1) &&
           witness_transport_process_id() == owner_id;
}

int witness_transport_loader_injected(void) {
    return atomic_load_explicit(&loader_injected, memory_order_relaxed);
}

static int kernel_error(long result) {
    // Linux reserves the last 4095 negative values for syscall errors
    return (unsigned long)result >= (unsigned long)-4095;
}

static void initialize_owner_sentinel(void) {
    // Linux x86-64 has 4096-byte base pages
    const unsigned long size = 4096;
    long mapped = kernel_call(SYS_mmap, 0, size, PROT_READ | PROT_WRITE,
                              MAP_PRIVATE | MAP_ANONYMOUS, (unsigned long)-1, 0);
    if (kernel_error(mapped)) return;
    if (!mapped) {
        (void)kernel_call(SYS_munmap, 0, size, 0, 0, 0, 0);
        return;
    }
    uint32_t *page = (uint32_t *)(uintptr_t)mapped;
    *page = 1;
    // The test build forces this branch to exercise the raw-PID fallback
#ifdef WITNESS_TRANSPORT_TEST_NO_WIPE
    long advised = -ENOSYS;
#else
    long advised = kernel_call(SYS_madvise, (unsigned long)(uintptr_t)page, size, MADV_WIPEONFORK, 0, 0, 0);
#endif
    if (advised != 0 || kernel_call(SYS_mprotect, (unsigned long)(uintptr_t)page, size, PROT_READ, 0, 0, 0) != 0) {
        (void)kernel_call(SYS_munmap, (unsigned long)(uintptr_t)page, size, 0, 0, 0, 0);
        return;
    }
    owner_sentinel = page;
}

static _Noreturn void bootstrap_exit(void) {
    // Avoid libc exit handlers and interposed termination functions
    for (;;) {
        (void)kernel_call(SYS_exit_group, 125, 0, 0, 0, 0, 0);
        (void)kernel_call(SYS_exit, 125, 0, 0, 0, 0, 0);
    }
}

static int hex_digit(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    return -1;
}

static int descriptor_number(const char **cursor) {
    const char *text = *cursor;
    unsigned value = 0;
    if (*text < '0' || *text > '9') return -1;
    do {
        unsigned digit = (unsigned)(*text - '0');
        if (value > ((unsigned)INT_MAX - digit) / 10U) return -1;
        value = value * 10U + digit;
        ++text;
    } while (*text >= '0' && *text <= '9');
    *cursor = text;
    return value >= 10U ? (int)value : -1;
}

static const char *environment_value(char **environment, const char *name) {
    for (char **entry = environment; entry && *entry; ++entry) {
        size_t index = 0;
        while (name[index] && (*entry)[index] == name[index]) ++index;
        if (!name[index] && (*entry)[index] == '=') return *entry + index + 1;
    }
    return NULL;
}

static void remove_environment(char **environment, const char *name) {
    for (char **entry = environment; entry && *entry;) {
        size_t index = 0;
        while (name[index] && (*entry)[index] == name[index]) ++index;
        if (!name[index] && (*entry)[index] == '=') {
            // Clear the original process environment bytes as well as the pointer
            volatile char *byte = *entry;
            while (*byte) *byte++ = '\0';
            char **next = entry;
            do { next[0] = next[1]; } while (*next++);
        } else {
            ++entry;
        }
    }
}

static struct shared_header *map_channel(int fd, const unsigned char token[16]) {
    struct stat info;
    long status = kernel_call(SYS_fstat, (unsigned long)fd, (unsigned long)(uintptr_t)&info, 0, 0, 0, 0);
    if (status != 0 || !S_ISREG(info.st_mode) || info.st_size < (off_t)(HEADER_BYTES + SLOT_BYTES)) return NULL;
    uint64_t size = (uint64_t)info.st_size;
    if (size > HEADER_BYTES + (uint64_t)MAX_SLOTS * SLOT_BYTES || (size - HEADER_BYTES) % SLOT_BYTES != 0) return NULL;
    long seals = kernel_call(SYS_fcntl, (unsigned long)fd, F_GET_SEALS, 0, 0, 0, 0);
    if (kernel_error(seals) || (seals & (F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)) !=
                     (F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)) return NULL;
    long mapped = kernel_call(SYS_mmap, 0, (unsigned long)size, PROT_READ | PROT_WRITE, MAP_SHARED,
                              (unsigned long)fd, 0);
    if (kernel_error(mapped)) return NULL;
    if (!mapped) {
        (void)kernel_call(SYS_munmap, 0, (unsigned long)size, 0, 0, 0, 0);
        return NULL;
    }
    void *mapping = (void *)(uintptr_t)mapped;
    struct shared_header *header = mapping;
    static const char magic[8] = {'W', 'L', 'C', 'H', 'A', 'N', '0', '2'};
    int valid = header->capacity == (size - HEADER_BYTES) / SLOT_BYTES && header->slot_bytes == SLOT_BYTES &&
        atomic_load_explicit(&header->reserved, memory_order_relaxed) == 0 &&
        atomic_load_explicit(&header->loss, memory_order_relaxed) == 0 &&
        atomic_load_explicit(&header->ready, memory_order_relaxed) == 0 &&
        atomic_load_explicit(&header->boundary, memory_order_relaxed) == 0;
    for (size_t index = 0; index < sizeof(magic); ++index) valid &= header->magic[index] == magic[index];
    for (size_t index = 0; index < 16; ++index) valid &= header->token[index] == token[index];
    for (size_t index = 0; index < sizeof(header->padding); ++index) valid &= header->padding[index] == 0;
    if (!valid) {
        (void)kernel_call(SYS_munmap, (unsigned long)(uintptr_t)mapping, (unsigned long)size, 0, 0, 0, 0);
        return NULL;
    }
    return header;
}

static int proc_environ_has_loader(void) {
    // An LD_AUDIT module's la_version runs before .preinit_array and may unsetenv("LD_AUDIT"),
    // mutating environ pointers while leaving the kernel's initial /proc/self/environ intact.
    long fd = kernel_call(SYS_openat, (unsigned long)(long)AT_FDCWD,
                          (unsigned long)(uintptr_t)"/proc/self/environ",
                          O_RDONLY | O_CLOEXEC, 0, 0, 0);
    if (kernel_error(fd)) return 1;
    static const char preload_key[] = "LD_PRELOAD=";
    static const char audit_key[] = "LD_AUDIT=";
    char buffer[4096];
    int at_start = 1;
    int preload_pos = 0;
    int audit_pos = 0;
    int need_nonempty = 0;
    int found = 0;
    for (;;) {
        long count = kernel_call(SYS_read, (unsigned long)fd, (unsigned long)(uintptr_t)buffer,
                                 sizeof(buffer), 0, 0, 0);
        if (count == -EINTR) continue;
        if (kernel_error(count)) { found = 1; break; }
        if (count == 0) break;
        for (long i = 0; i < count; ++i) {
            char ch = buffer[i];
            if (ch == '\0') {
                at_start = 1;
                preload_pos = 0;
                audit_pos = 0;
                need_nonempty = 0;
                continue;
            }
            if (need_nonempty) { found = 1; break; }
            if (at_start) {
                at_start = 0;
                preload_pos = ch == preload_key[0] ? 1 : -1;
                audit_pos = ch == audit_key[0] ? 1 : -1;
                continue;
            }
            if (preload_pos > 0) {
                if (ch == preload_key[preload_pos]) {
                    if (++preload_pos == (int)(sizeof(preload_key) - 1)) {
                        need_nonempty = 1;
                        preload_pos = -1;
                    }
                } else {
                    preload_pos = -1;
                }
            }
            if (audit_pos > 0) {
                if (ch == audit_key[audit_pos]) {
                    if (++audit_pos == (int)(sizeof(audit_key) - 1)) {
                        need_nonempty = 1;
                        audit_pos = -1;
                    }
                } else {
                    audit_pos = -1;
                }
            }
        }
        if (found) break;
    }
    (void)kernel_call(SYS_close, (unsigned long)fd, 0, 0, 0, 0, 0);
    return found;
}

static void bootstrap(int argc, char **argv, char **environment) {
    (void)argc;
    (void)argv;
    // The transport preinitializer runs before application preinitializers
    owner_id = witness_transport_process_id();
    initialize_owner_sentinel();
    // Keep the loader state even if an audit module or constructor erases the variables
    const char *preload = environment_value(environment, "LD_PRELOAD");
    const char *audit = environment_value(environment, "LD_AUDIT");
    atomic_store_explicit(&loader_injected,
        (preload && *preload) || (audit && *audit) || proc_environ_has_loader(),
        memory_order_relaxed);
    const char *text = environment_value(environment, "WL_OBSERVER_TRANSPORT");
    if (!text) {
        // Only explicitly built test harnesses may use direct descriptors
#if defined(WITNESS_TRANSPORT_TEST_LEGACY) || defined(WITNESS_TRANSPORT_TEST_DSO)
        transport_mode = -1;
#endif
        return;
    }
    unsigned char token[16];
    for (size_t index = 0; index < 16; ++index) {
        if (!text[index * 2] || !text[index * 2 + 1]) bootstrap_exit();
        int high = hex_digit(text[index * 2]);
        int low = hex_digit(text[index * 2 + 1]);
        if (high < 0 || low < 0) bootstrap_exit();
        token[index] = (unsigned char)((high << 4) | low);
    }
    if (text[32] != ':') bootstrap_exit();
    const char *fields = text + 33;
    int events_fd = descriptor_number(&fields);
    if (events_fd < 0 || *fields++ != ':') bootstrap_exit();
    int native_fd = descriptor_number(&fields);
    if (native_fd < 0 || *fields || events_fd == native_fd) bootstrap_exit();
    remove_environment(environment, "WL_OBSERVER_TRANSPORT");
    channels[0] = map_channel(events_fd, token);
    channels[1] = map_channel(native_fd, token);
    if (!channels[0] || !channels[1]) bootstrap_exit();
    capacities[0] = channels[0]->capacity;
    capacities[1] = channels[1]->capacity;
    // Keep only mappings so the application can freely reuse descriptor numbers
    long events_closed = kernel_call(SYS_close, (unsigned long)events_fd, 0, 0, 0, 0, 0);
    long native_closed = kernel_call(SYS_close, (unsigned long)native_fd, 0, 0, 0, 0, 0);
    if (events_closed != 0 || native_closed != 0) bootstrap_exit();
    transport_mode = 1;
    atomic_store_explicit(&channels[0]->ready, 1, memory_order_release);
    atomic_store_explicit(&channels[1]->ready, 1, memory_order_release);
}

// Standalone unload tests build a recorder in a DSO without the production transport
#ifdef WITNESS_TRANSPORT_TEST_DSO
extern char **environ;
__attribute__((constructor))
static void bootstrap_test_dso(void) {
    bootstrap(0, NULL, environ);
}
#else
// ELF preinitializers precede application and shared-library constructors
__attribute__((section(".preinit_array"), used))
static void (*const bootstrap_entry)(int, char **, char **) = bootstrap;
#endif

int witness_transport_legacy(void) {
#if defined(WITNESS_TRANSPORT_TEST_LEGACY) || defined(WITNESS_TRANSPORT_TEST_DSO)
    return transport_mode == -1;
#else
    return 0;
#endif
}

void witness_transport_mark_loss(void) {
#if defined(WITNESS_TRANSPORT_TEST_LEGACY) || defined(WITNESS_TRANSPORT_TEST_DSO)
    // A failed test pipe may be closed or full and cannot report later records
    if (transport_mode == -1) {
        atomic_store_explicit(&legacy_lost, 1, memory_order_relaxed);
        return;
    }
#endif
    if (transport_mode != 1) return;
    // Both channels become incomplete even if the target exits immediately
    atomic_store_explicit(&channels[0]->loss, 1, memory_order_release);
    atomic_store_explicit(&channels[1]->loss, 1, memory_order_release);
}

void __wl_mark_process_boundary(void) {
    if (transport_mode != 1) return;
    // The first marker survives a stop between the two channel updates
    atomic_store_explicit(&channels[0]->boundary, 1, memory_order_release);
    atomic_store_explicit(&channels[0]->loss, 1, memory_order_release);
    atomic_store_explicit(&channels[1]->loss, 1, memory_order_release);
}

int witness_transport_write(enum witness_channel channel, const char *data, size_t length) {
    if (channel != WITNESS_CHANNEL_EVENTS && channel != WITNESS_CHANNEL_NATIVE) return -1;
#if defined(WITNESS_TRANSPORT_TEST_LEGACY) || defined(WITNESS_TRANSPORT_TEST_DSO)
    if (transport_mode == -1) {
        if (atomic_load_explicit(&legacy_lost, memory_order_relaxed)) return -1;
        ssize_t written;
        do {
            written = (ssize_t)syscall(SYS_write, channel == WITNESS_CHANNEL_EVENTS ? 3 : 4, data, length);
        } while (written < 0 && errno == EINTR);
        return written == (ssize_t)length ? 0 : -1;
    }
#endif
    if (transport_mode != 1) return -1;
    struct shared_header *header = channels[channel];
    if (!length || length > SLOT_PAYLOAD) {
        atomic_store_explicit(&header->loss, 1, memory_order_relaxed);
        return -1;
    }
    uint32_t index = atomic_load_explicit(&header->reserved, memory_order_relaxed);
    do {
        if (index >= capacities[channel]) {
            atomic_store_explicit(&header->loss, 1, memory_order_relaxed);
            return -1;
        }
    } while (!atomic_compare_exchange_weak_explicit(&header->reserved, &index, index + 1,
                                                   memory_order_relaxed, memory_order_relaxed));
    struct shared_slot *slot = (struct shared_slot *)((unsigned char *)header + HEADER_BYTES) + index;
    slot->length = (uint32_t)length;
    for (size_t byte = 0; byte < length; ++byte) slot->payload[byte] = data[byte];
    // The commit is visible only after the length and all payload bytes
    atomic_store_explicit(&slot->committed, 1, memory_order_release);
    return 0;
}
