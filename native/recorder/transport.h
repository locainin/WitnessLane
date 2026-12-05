// Sends recorder records through the initialized capture transport

#ifndef WITNESS_RECORDER_TRANSPORT_H
#define WITNESS_RECORDER_TRANSPORT_H

#include <stddef.h>
#include <stdint.h>

enum witness_channel {
    WITNESS_CHANNEL_EVENTS,
    WITNESS_CHANNEL_NATIVE,
};

int witness_transport_write(enum witness_channel channel, const char *data, size_t length);
int witness_transport_legacy(void);
__attribute__((visibility("hidden"))) void witness_transport_mark_loss(void);

// Kernel identities remain correct when an application interposes libc
__attribute__((visibility("hidden"))) uint64_t witness_transport_process_id(void);
__attribute__((visibility("hidden"))) uint64_t witness_transport_thread_id(void);
__attribute__((visibility("hidden"))) uint64_t witness_transport_owner_id(void);
__attribute__((visibility("hidden"))) int witness_transport_is_owner(void);
__attribute__((visibility("hidden"))) int witness_transport_loader_injected(void);

// Marks an executed operation that may start unobserved work
__attribute__((visibility("hidden"))) void __wl_mark_process_boundary(void);
__attribute__((visibility("hidden"))) void __wl_check_indirect_boundary(const void *target);

#endif
