#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static void record(const char *message, size_t length) {
    const int saved = errno;
    const char *path = getenv("WL_REAP_GAP_MARKER");
    if (path != NULL) {
        int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
        if (fd >= 0) {
            (void)write(fd, message, length);
            (void)close(fd);
        }
    }
    errno = saved;
}

int waitid(idtype_t type, id_t id, siginfo_t *info, int options) {
    int (*next_waitid)(idtype_t, id_t, siginfo_t *, int) = dlsym(RTLD_NEXT, "waitid");
    if (next_waitid == NULL) {
        errno = ENOSYS;
        return -1;
    }
    int result = next_waitid(type, id, info, options);
    if (result == 0 && (options & WNOWAIT) != 0 && info != NULL && info->si_pid > 0) {
        int status;
        if (waitpid(info->si_pid, &status, WNOHANG) == info->si_pid) {
            record("reaped\n", sizeof("reaped\n") - 1);
        }
    }
    return result;
}

int killpg(pid_t group, int signal_number) {
    (void)group;
    (void)signal_number;
    record("numeric-group-signal\n", sizeof("numeric-group-signal\n") - 1);
    errno = ESRCH;
    return -1;
}

int kill(pid_t pid, int signal_number) {
    if (pid < 0) {
        record("numeric-group-signal\n", sizeof("numeric-group-signal\n") - 1);
        errno = ESRCH;
        return -1;
    }
    int (*next_kill)(pid_t, int) = dlsym(RTLD_NEXT, "kill");
    if (next_kill == NULL) {
        errno = ENOSYS;
        return -1;
    }
    return next_kill(pid, signal_number);
}
