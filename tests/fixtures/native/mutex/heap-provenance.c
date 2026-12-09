// Keeps one heap-allocated mutex live across a C callback and Rust operation
// Both paths execute the same Rust unlock site on the same storage field

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct allocation {
    uint64_t marker;
    pthread_mutex_t mutex;
};

struct task {
    struct allocation *allocation;
    int control;
    int result;
};

extern int foreign_attempt(void *mutex, int control);

static void require(int status) {
    if (status != 0) abort();
}

static void *run(void *argument) {
    struct task *task = argument;
    task->result = foreign_attempt(&task->allocation->mutex, task->control);
    return NULL;
}

int main(void) {
    const char *selection = getenv("WL_MUTEX_CONTROL");
    if (selection == NULL || (strcmp(selection, "0") != 0 && strcmp(selection, "1") != 0)) return 2;
    const int control = strcmp(selection, "1") == 0;
    struct allocation *allocation = calloc(1, sizeof(*allocation));
    if (allocation == NULL) return 3;
    pthread_mutexattr_t attributes;
    require(pthread_mutexattr_init(&attributes));
    require(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_ERRORCHECK));
    require(pthread_mutex_init(&allocation->mutex, &attributes));
    require(pthread_mutexattr_destroy(&attributes));
    require(pthread_mutex_lock(&allocation->mutex));
    if (control) require(pthread_mutex_unlock(&allocation->mutex));
    struct task task = { .allocation = allocation, .control = control, .result = -1 };
    pthread_t thread;
    require(pthread_create(&thread, NULL, run, &task));
    require(pthread_join(thread, NULL));
    if (task.result != (control ? 0 : EPERM)) abort();
    if (!control) require(pthread_mutex_unlock(&allocation->mutex));
    require(pthread_mutex_destroy(&allocation->mutex));
    free(allocation);
    return 0;
}

/*
use core::ffi::{c_int, c_void};

unsafe extern "C" {
    fn pthread_mutex_lock(mutex: *mut c_void) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut c_void) -> c_int;
}

/// Attempts one operation on the mutex retained by the C caller
///
/// # Safety
/// The pointer must name a live ERRORCHECK mutex until this call returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn foreign_attempt(mutex: *mut c_void, control: c_int) -> c_int {
    if mutex.is_null() {
        return -1;
    }
    if control != 0 {
        // SAFETY: C keeps the mutex alive and released until this worker returns
        let status = unsafe { pthread_mutex_lock(mutex) };
        if status != 0 {
            return status;
        }
    }
    // SAFETY: C retains the mutex and ERRORCHECK defines a non-owner rejection
    unsafe { pthread_mutex_unlock(mutex) }
}
*/
