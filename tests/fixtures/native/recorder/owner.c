// Exercises owner detection across threads, forks, clone and exec
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#include "transport.h"

static void *thread_owner(void *unused) {
    (void)unused;
    return witness_transport_is_owner() ? NULL : (void *)1;
}

static int wait_child(pid_t child) {
    int status;
    return child > 0 && waitpid(child, &status, 0) == child &&
        WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

static void child_check(void) {
    if (witness_transport_is_owner()) _exit(10);
    pid_t grandchild = fork();
    if (grandchild == 0) _exit(witness_transport_is_owner() ? 11 : 0);
    _exit(wait_child(grandchild) ? 0 : 12);
}

int main(int argc, char **argv) {
    if (!witness_transport_is_owner()) return 1;
    if (argc == 2 && strcmp(argv[1], "measure") == 0) {
        for (int count = 0; count < 1000; ++count) {
            if (!witness_transport_is_owner()) return 2;
        }
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "exec") == 0) return 0;
    pthread_t thread;
    void *result;
    if (pthread_create(&thread, NULL, thread_owner, NULL) ||
        pthread_join(thread, &result) || result) return 3;

    for (int mode = 0; mode < 4; ++mode) {
        pid_t child = mode == 0 ? fork() : mode == 1 ? _Fork() :
            mode == 2 ? (pid_t)syscall(SYS_fork) :
            (pid_t)syscall(SYS_clone, SIGCHLD, NULL, NULL, NULL, 0);
        if (child == 0) child_check();
        if (!wait_child(child) || !witness_transport_is_owner()) return 4 + mode;
    }

    pid_t child = fork();
    if (child == 0) {
        if (witness_transport_is_owner()) _exit(20);
        execl(argv[0], argv[0], "exec", (char *)NULL);
        _exit(21);
    }
    if (!wait_child(child) || !witness_transport_is_owner()) return 8;
    puts("owner checks passed");
    return 0;
}
