#define _GNU_SOURCE
#include "process-owner.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

_Noreturn static void launch_failure(int fd, int error) {
    // A fixed record keeps launch errors distinct from program exit codes
    while (write(fd, &error, sizeof(error)) < 0 && errno == EINTR) {}
    _exit(126);
}

static int decode_value(unsigned char value) {
    if (value >= 'A' && value <= 'Z') return value - 'A';
    if (value >= 'a' && value <= 'z') return value - 'a' + 26;
    if (value >= '0' && value <= '9') return value - '0' + 52;
    if (value == '+') return 62;
    if (value == '/') return 63;
    return -1;
}

static char **decode_environment(const char *encoded) {
    if (!encoded) { errno = EINVAL; return NULL; }
    size_t length = strlen(encoded);
    if (length % 4 != 0 || length > 1024 * 1024) { errno = EINVAL; return NULL; }
    char *data = malloc(length / 4 * 3 + 1);
    if (!data) return NULL;
    size_t used = 0;
    for (size_t i = 0; i < length; i += 4) {
        int a = decode_value((unsigned char)encoded[i]);
        int b = decode_value((unsigned char)encoded[i + 1]);
        int c = encoded[i + 2] == '=' ? -2 : decode_value((unsigned char)encoded[i + 2]);
        int d = encoded[i + 3] == '=' ? -2 : decode_value((unsigned char)encoded[i + 3]);
        if (a < 0 || b < 0 || c == -1 || d == -1 ||
            (c == -2 && (d != -2 || (b & 15))) ||
            (d == -2 && c >= 0 && (c & 3)) ||
            ((c == -2 || d == -2) && i + 4 != length)) {
            free(data); errno = EINVAL; return NULL;
        }
        data[used++] = (char)((a << 2) | (b >> 4));
        if (c >= 0) data[used++] = (char)((b << 4) | (c >> 2));
        if (d >= 0) data[used++] = (char)((c << 6) | d);
    }
    if (used && data[used - 1] != '\0') { free(data); errno = EINVAL; return NULL; }
    size_t count = 0;
    for (size_t i = 0; i < used;) {
        const char *entry = data + i;
        size_t entry_length = strlen(entry);
        const char *equals = strchr(entry, '=');
        if (!equals || equals == entry) { free(data); errno = EINVAL; return NULL; }
        ++count;
        i += entry_length + 1;
    }
    char **env = calloc(count + 1, sizeof(*env));
    if (!env) { free(data); return NULL; }
    if (!count) { free(data); return env; }
    size_t index = 0;
    for (size_t i = 0; i < used; i += strlen(data + i) + 1) env[index++] = data + i;
    return env;
}

int exec_target(int argc, char **argv) {
    if (argc < 4 || strcmp(argv[2], "--") != 0) launch_failure(WL_EXEC_FD, EINVAL);
    char **target_env = decode_environment(getenv("WL_OWNER_ENV"));
    if (!target_env) launch_failure(WL_EXEC_FD, errno);
    // Only the final target receives its original loader variables
    if (fcntl(WL_EXEC_FD, F_SETFD, FD_CLOEXEC) < 0) launch_failure(WL_EXEC_FD, errno);
    if (write(WL_EXEC_FD, "R", 1) != 1) _exit(126);
    environ = target_env;
    execvp(argv[3], argv + 3);
    launch_failure(WL_EXEC_FD, errno);
    return 126;
}

int launch_target(int cgroup_procs, int control_fd, int status_fd, char **prefix,
                  char **target, pid_t *pid, int *handoff_fd) {
    int pipe_fds[2];
    if (pipe2(pipe_fds, O_CLOEXEC) < 0) return -1;
    char self[PATH_MAX + 1];
    ssize_t length = readlink("/proc/self/exe", self, PATH_MAX);
    if (length < 0 || length == PATH_MAX) {
        int error = length < 0 ? errno : ENAMETOOLONG;
        close(pipe_fds[0]); close(pipe_fds[1]); errno = error; return -1;
    }
    self[length] = '\0';
    size_t prefix_count = 0, target_count = 0;
    while (prefix[prefix_count]) ++prefix_count;
    while (target[target_count]) ++target_count;
    char **args = calloc(prefix_count + target_count + 4, sizeof(*args));
    if (!args) { int error = errno; close(pipe_fds[0]); close(pipe_fds[1]); errno = error; return -1; }
    for (size_t i = 0; i < prefix_count; ++i) args[i] = prefix[i];
    args[prefix_count] = self;
    args[prefix_count + 1] = "--exec-target";
    args[prefix_count + 2] = "--";
    for (size_t i = 0; i < target_count; ++i) args[prefix_count + 3 + i] = target[i];
    *pid = fork();
    if (*pid < 0) {
        int error = errno; free(args); close(pipe_fds[0]); close(pipe_fds[1]); errno = error; return -1;
    }
    if (*pid == 0) {
        close(pipe_fds[0]);
        if (setsid() < 0 || write(cgroup_procs, "0", 1) != 1) launch_failure(pipe_fds[1], errno);
        close(cgroup_procs);
        close(control_fd);
        close(status_fd);
        if (pipe_fds[1] != WL_EXEC_FD) {
            if (dup2(pipe_fds[1], WL_EXEC_FD) < 0) launch_failure(pipe_fds[1], errno);
            close(pipe_fds[1]);
        } else if (fcntl(WL_EXEC_FD, F_SETFD, 0) < 0) launch_failure(WL_EXEC_FD, errno);
        // Wrappers run with a fixed environment until they drop privileges
        const char *payload = getenv("WL_OWNER_ENV");
        if (!payload) launch_failure(WL_EXEC_FD, EINVAL);
        size_t payload_size = strlen(payload) + sizeof("WL_OWNER_ENV=");
        char *payload_entry = malloc(payload_size);
        if (!payload_entry) launch_failure(WL_EXEC_FD, errno);
        snprintf(payload_entry, payload_size, "WL_OWNER_ENV=%s", payload);
        char *safe_env[] = {"PATH=/usr/bin:/bin", "LANG=C", payload_entry, NULL};
        environ = safe_env;
        // The owner ignores a broken status pipe, but the target must not
        signal(SIGPIPE, SIG_DFL);
        execvp(args[0], args);
        launch_failure(WL_EXEC_FD, errno);
    }
    free(args);
    close(pipe_fds[1]);
    *handoff_fd = pipe_fds[0];
    return 0;
}
