#define _GNU_SOURCE
#include "process-owner.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/wait.h>
#include <unistd.h>

struct owner {
    int control, status, kill, events, procs, freeze, handoff;
    pid_t pid;
    int launching, failed, reported;
    unsigned char launch_data[1 + sizeof(int)];
    size_t launch_used;
};

#define CONTROL_INTERRUPTED (-2)

__attribute__((format(printf, 2, 3)))
static int report(int fd, const char *format, ...) {
    char line[128];
    va_list args;
    va_start(args, format);
    int length = vsnprintf(line, sizeof(line), format, args);
    va_end(args);
    if (length < 0 || (size_t)length >= sizeof(line)) return -1;
    size_t used = 0;
    while (used < (size_t)length) {
        ssize_t count = write(fd, line + used, (size_t)length - used);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        used += (size_t)count;
    }
    return 0;
}

static int cgroup_event(int fd, const char *name) {
    char text[512];
    if (lseek(fd, 0, SEEK_SET) < 0) return -1;
    ssize_t length = read(fd, text, sizeof(text) - 1);
    if (length <= 0) return -1;
    text[length] = '\0';
    char *save = NULL;
    for (const char *line = strtok_r(text, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        size_t name_length = strlen(name);
        if (strncmp(line, name, name_length) == 0 && line[name_length] == ' ' &&
            (line[name_length + 1] == '0' || line[name_length + 1] == '1') && line[name_length + 2] == '\0') {
            return line[name_length + 1] - '0';
        }
    }
    errno = EIO;
    return -1;
}

static int kill_group(const struct owner *owner) {
    // The PID stays reserved until waitpid, including before cgroup entry
    if (owner->pid > 0 && kill(owner->pid, SIGKILL) < 0 && errno != ESRCH) return -1;
    if (lseek(owner->kill, 0, SEEK_SET) < 0) return -1;
    return write(owner->kill, "1", 1) == 1 ? 0 : -1;
}

static int finalize(const struct owner *owner) {
    if (kill_group(owner) < 0) return -1;
    for (;;) {
        int active = cgroup_event(owner->events, "populated");
        if (active < 0) return -1;
        if (!active) break;
        struct pollfd event = {owner->events, POLLPRI, 0};
        if (poll(&event, 1, 100) < 0 && errno != EINTR) return -1;
    }
    // Reaping is last so the process-group number cannot be recycled early
    while (waitpid(owner->pid, NULL, 0) < 0) {
        if (errno != EINTR) return -1;
    }
    return 0;
}

static int close_unused(const struct owner *owner) {
    DIR *directory = opendir("/proc/self/fd");
    if (!directory) return -1;
    int directory_fd = dirfd(directory);
    const struct dirent *entry;
    while ((entry = readdir(directory))) {
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (*entry->d_name == '\0' || *end != '\0' || fd < 0) continue;
        if (fd != directory_fd && fd != owner->control && fd != owner->status &&
            fd != owner->kill && fd != owner->events && fd != owner->procs &&
            fd != owner->freeze && fd != owner->handoff) close((int)fd);
    }
    return closedir(directory);
}

static int read_stat_state(const char *path) {
    char text[4096];
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    ssize_t length = read(fd, text, sizeof(text) - 1);
    close(fd);
    if (length <= 0) return -1;
    text[length] = '\0';
    const char *end = strrchr(text, ')');
    return end && end[1] == ' ' && end[2] ? end[2] : -1;
}

static int group_state(pid_t pid, int *live_out, int *stopped_out) {
    // Allow a zombie leader alongside live worker threads after pthread_exit
    char dir_path[64];
    snprintf(dir_path, sizeof(dir_path), "/proc/%ld/task", (long)pid);
    DIR *directory = opendir(dir_path);
    if (!directory) return 0;
    int live = 0, stopped = 0;
    const struct dirent *entry;
    while ((entry = readdir(directory))) {
        char *end;
        errno = 0;
        long tid = strtol(entry->d_name, &end, 10);
        if (errno != 0 || *entry->d_name == '\0' || *end != '\0' || tid <= 0) continue;
        char stat_path[96];
        snprintf(stat_path, sizeof(stat_path), "/proc/%ld/task/%ld/stat", (long)pid, tid);
        int state = read_stat_state(stat_path);
        if (state < 0 || state == 'Z' || state == 'X') continue;
        ++live;
        if (state == 'T' || state == 't') ++stopped;
    }
    closedir(directory);
    *live_out = live;
    *stopped_out = stopped;
    return live > 0;
}

static int control_pending(const struct owner *owner, int timeout) {
    struct pollfd control = {owner->control, POLLIN, 0};
    int ready = poll(&control, 1, timeout);
    if (ready == 0) return 0;
    // A queued command or a closed pipe must interrupt a pending stop
    return 1;
}

static int change_stop(const struct owner *owner, int signal_number) {
    pid_t pid = owner->pid;
    if (control_pending(owner, 0)) return CONTROL_INTERRUPTED;
    int live = 0, stopped = 0;
    if (!group_state(pid, &live, &stopped)) return 0;
    if (kill(-pid, signal_number) < 0) return 0;
    for (int i = 0; i < 400; ++i) {
        if (control_pending(owner, 0)) return CONTROL_INTERRUPTED;
        if (!group_state(pid, &live, &stopped)) return 0;
        if (signal_number == SIGSTOP ? (stopped == live) : (stopped == 0)) return 1;
        if (control_pending(owner, 5)) return CONTROL_INTERRUPTED;
    }
    return 0;
}

static int set_freeze_nowait(const struct owner *owner, int freeze) {
    if (lseek(owner->freeze, 0, SEEK_SET) < 0) return -1;
    char value = freeze ? '1' : '0';
    return write(owner->freeze, &value, 1) == 1 ? 0 : -1;
}

static int set_freeze(const struct owner *owner, int freeze) {
    if (control_pending(owner, 0)) return CONTROL_INTERRUPTED;
    if (set_freeze_nowait(owner, freeze) < 0) return -1;
    for (int i = 0; i < 400; ++i) {
        if (control_pending(owner, 0)) return CONTROL_INTERRUPTED;
        int state = cgroup_event(owner->events, "frozen");
        if (state < 0) return -1;
        if (state == freeze) return 0;
        if (control_pending(owner, 5)) return CONTROL_INTERRUPTED;
    }
    errno = ETIMEDOUT;
    return -1;
}

static int only_leader(const struct owner *owner) {
    char text[4096];
    if (lseek(owner->procs, 0, SEEK_SET) < 0) return 0;
    ssize_t length = read(owner->procs, text, sizeof(text) - 1);
    if (length <= 0 || length == (ssize_t)sizeof(text) - 1) return 0;
    text[length] = '\0';
    char *end;
    errno = 0;
    long pid = strtol(text, &end, 10);
    return !errno && pid == owner->pid && end != text && strcmp(end, "\n") == 0;
}

static int stop_target(const struct owner *owner) {
    int stopped = change_stop(owner, SIGSTOP);
    if (stopped != 1) {
        if (stopped != CONTROL_INTERRUPTED) kill(-owner->pid, SIGCONT);
        return 0;
    }
    // Freeze detached sessions too before checking the set being observed
    int frozen = set_freeze(owner, 1);
    if (frozen == 0 && only_leader(owner)) return 1;
    if (frozen == CONTROL_INTERRUPTED) return 0;
    int thawed = set_freeze(owner, 0);
    if (thawed < 0) {
        if (thawed != CONTROL_INTERRUPTED) kill_group(owner);
    } else if (change_stop(owner, SIGCONT) == 0) {
        // Resume the rest of the group even if its leader has already exited
        kill(-owner->pid, SIGCONT);
    }
    return 0;
}

static int continue_target(const struct owner *owner) {
    int thawed = set_freeze(owner, 0);
    if (thawed < 0) {
        if (thawed != CONTROL_INTERRUPTED) kill_group(owner);
        return 0;
    }
    return change_stop(owner, SIGCONT) == 1;
}

static int report_exit(struct owner *owner, int wait) {
    siginfo_t info = {0};
    if (owner->launching || owner->failed || owner->reported) return 0;
    int options = WEXITED | WNOWAIT | (wait ? 0 : WNOHANG);
    while (waitid(P_PID, (id_t)owner->pid, &info, options) < 0) {
        if (errno != EINTR) return -1;
    }
    if (!info.si_pid) return 0;
    owner->reported = 1;
    if (info.si_code == CLD_EXITED) return report(owner->status, "X %d -\n", info.si_status);
    return report(owner->status, "X - %d\n", info.si_status);
}

static int launch_event(struct owner *owner) {
    unsigned char data[16];
    ssize_t count = read(owner->handoff, data, sizeof(data));
    if (count < 0 && errno == EINTR) return 0;
    if (count < 0) return -1;
    if (count > 0) {
        if ((size_t)count > sizeof(owner->launch_data) - owner->launch_used) { errno = EPROTO; return -1; }
        memcpy(owner->launch_data + owner->launch_used, data, (size_t)count);
        owner->launch_used += (size_t)count;
        return 0;
    }
    close(owner->handoff);
    owner->handoff = -1;
    owner->launching = 0;
    if (owner->launch_used == 1 && owner->launch_data[0] == 'R') {
        return report(owner->status, "P %ld\n", (long)owner->pid);
    }
    int error = ECHILD;
    if (owner->launch_used == sizeof(error)) memcpy(&error, owner->launch_data, sizeof(error));
    if (owner->launch_used == sizeof(error) + 1 && owner->launch_data[0] == 'R') {
        memcpy(&error, owner->launch_data + 1, sizeof(error));
    }
    owner->failed = 1;
    return report(owner->status, "E %d\n", error);
}

static int serve(struct owner *owner) {
    for (;;) {
        if (report_exit(owner, 0) < 0) break;
        struct pollfd fds[] = {{owner->control, POLLIN, 0}, {owner->handoff, POLLIN, 0}};
        if (poll(fds, 2, 25) < 0) { if (errno == EINTR) continue; break; }
        if (fds[0].revents) {
            char command;
            ssize_t count = read(owner->control, &command, 1);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) break;
            if (command == 'F') {
                if (owner->launching) {
                    owner->launching = 0;
                    owner->failed = 1;
                    close(owner->handoff);
                    owner->handoff = -1;
                    if (report(owner->status, "E %d\n", ECANCELED) < 0) break;
                } else if (!owner->failed && !owner->reported) {
                    if (kill_group(owner) < 0 || report_exit(owner, 1) < 0) break;
                }
                if (finalize(owner) < 0) return 1;
                return report(owner->status, "F\n") == 0 ? 0 : 1;
            }
            if (command == 'K') {
                int success = kill_group(owner) == 0;
                if (owner->launching) {
                    owner->launching = 0;
                    owner->failed = 1;
                    close(owner->handoff);
                    owner->handoff = -1;
                    if (report(owner->status, "E %d\n", ECANCELED) < 0) break;
                }
                if (report(owner->status, "A K %d\n", success) < 0) break;
            } else if (command == 'S' || command == 'C') {
                int success = !owner->launching && !owner->failed &&
                    (command == 'S' ? stop_target(owner) : continue_target(owner));
                if (report(owner->status, "A %c %d\n", command, success) < 0) break;
            } else {
                char safe = (command >= 0x21 && command <= 0x7e) ? command : '?';
                if (report(owner->status, "A %c 0\n", safe) < 0) break;
            }
            continue;
        }
        if (owner->launching && fds[1].revents && launch_event(owner) < 0) break;
    }
    // Losing the control or status pipe must not leave a target behind
    finalize(owner);
    return 1;
}

static int parse_fd(const char *text) {
    char *end;
    errno = 0;
    long value = strtol(text, &end, 10);
    if (errno || *text == '\0' || *end || value < 3 || value > 1048576 || value == WL_EXEC_FD) return -1;
    return (int)value;
}

static int open_cgroup(const char *path, struct owner *owner) {
    int dir = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (dir < 0) return -1;
    struct stat statbuf;
    struct statfs filesystem;
    if (fstat(dir, &statbuf) < 0 || fstatfs(dir, &filesystem) < 0) { close(dir); return -1; }
    if (filesystem.f_type != CGROUP2_SUPER_MAGIC || statbuf.st_uid != 0 || (statbuf.st_mode & 0022)) {
        close(dir); errno = EPERM; return -1;
    }
    owner->procs = openat(dir, "cgroup.procs", O_RDWR | O_CLOEXEC | O_NOFOLLOW);
    if (owner->procs < 0) goto fail;
    owner->kill = openat(dir, "cgroup.kill", O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
    if (owner->kill < 0) goto fail;
    owner->events = openat(dir, "cgroup.events", O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (owner->events < 0) goto fail;
    owner->freeze = openat(dir, "cgroup.freeze", O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
    if (owner->freeze < 0) goto fail;
    close(dir);
    dir = -1;
    int active = cgroup_event(owner->events, "populated");
    if (active != 0) { if (active > 0) errno = EBUSY; goto fail; }
    return 0;

fail:;
    int error = errno;
    if (owner->procs >= 0) close(owner->procs);
    if (owner->kill >= 0) close(owner->kill);
    if (owner->events >= 0) close(owner->events);
    if (owner->freeze >= 0) close(owner->freeze);
    if (dir >= 0) close(dir);
    errno = error;
    return -1;
}

int main(int argc, char **argv) {
    if (argc >= 2 && strcmp(argv[1], "--exec-target") == 0) return exec_target(argc, argv);
    struct owner owner = {.control = -1, .status = -1, .kill = -1, .events = -1,
                          .procs = -1, .freeze = -1, .handoff = -1};
    if (argc < 7 || strcmp(argv[4], "--") != 0) return 1;
    owner.control = parse_fd(argv[2]);
    owner.status = parse_fd(argv[3]);
    if (owner.control < 0 || owner.status < 0 || owner.control == owner.status) return 1;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGCHLD, SIG_DFL);
    int target_index = 5;
    while (target_index < argc && strcmp(argv[target_index], "--target") != 0) ++target_index;
    if (target_index == argc || target_index + 1 == argc) {
        report(owner.status, "E %d\n", EINVAL); return 1;
    }
    argv[target_index] = NULL;
    if (open_cgroup(argv[1], &owner) < 0) {
        report(owner.status, "E %d\n", errno); return 1;
    }
    if (launch_target(owner.procs, owner.control, owner.status, argv + 5, argv + target_index + 1,
                      &owner.pid, &owner.handoff) < 0) {
        report(owner.status, "E %d\n", errno); return 1;
    }
    owner.launching = 1;
    if (close_unused(&owner) < 0) { finalize(&owner); return 1; }
    return serve(&owner);
}
