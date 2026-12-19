// A detour loops back to a route already reserved by this walk

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t nodes[3];
extern int next_node(int current, int detour);

static int visit(int node, int detour, unsigned path) {
    if (node < 0) return 0;
    if (node >= 3) abort();
    // Keep every reservation until the complete route has been inspected
    unsigned bit = 1u << node;
    int code = pthread_mutex_lock(&nodes[node]);
    if (path & bit) {
        if (code != EDEADLK) abort();
        return -1;
    }
    check(code);
    int rest = visit(next_node(node, detour), detour, path | bit);
    check(pthread_mutex_unlock(&nodes[node]));
    return rest < 0 ? -1 : 1 + rest;
}

int route_length(int start, int detour) { return visit(start, detour, 0); }

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&nodes[0], &attr));
    check(pthread_mutex_init(&nodes[1], &attr));
    check(pthread_mutex_init(&nodes[2], &attr));
    check(pthread_mutexattr_destroy(&attr));

    if (route_length(0, 0) != 3) abort();
    if (route_length(0, 1) != -1) abort();
    // A failed route must return every reservation
    if (route_length(1, 0) != 2) abort();

    check(pthread_mutex_destroy(&nodes[2]));
    check(pthread_mutex_destroy(&nodes[1]));
    check(pthread_mutex_destroy(&nodes[0]));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn next_node(current: c_int, detour: c_int) -> c_int {
    match current {
        0 => 1,
        1 => 2,
        2 if detour != 0 => 1,
        _ => -1,
    }
}
*/
