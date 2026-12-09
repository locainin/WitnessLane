#include <errno.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

static int denied(const char *path, int flags) {
    int fd = open(path, flags);
    if (fd >= 0) { close(fd); fprintf(stderr, "open succeeded: %s\n", path); return 0; }
    if (errno != EACCES && errno != EPERM && errno != ENOENT) { perror(path); return 0; }
    return 1;
}

int main(void) {
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct caps[2] = {{0}, {0}};
    if (getuid() != 1000 || geteuid() != 1000 || getgid() != 1000 || getegid() != 1000) return 1;
    if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1 || syscall(SYS_capget, &header, caps) != 0) return 2;
    if (caps[0].effective || caps[0].permitted || caps[0].inheritable || caps[1].effective || caps[1].permitted || caps[1].inheritable) return 3;
    if (prctl(PR_CAPBSET_READ, 0, 0, 0, 0) != 0) return 4;
    const int resources[] = {RLIMIT_NPROC, RLIMIT_NOFILE, RLIMIT_FSIZE, RLIMIT_CORE, RLIMIT_CPU};
    const rlim_t limits[] = {64, 128, 134217728, 0, 30};
    for (int index = 0; index < 5; index++) {
        struct rlimit limit;
        if (getrlimit(resources[index], &limit) != 0 || limit.rlim_cur != limits[index] || limit.rlim_max != limits[index]) return 14;
    }
    if (!denied("/dev/console", O_WRONLY) || !denied("/dev/ttyS0", O_WRONLY)) return 5;
    char path[128];
    for (int fd = 0; fd <= 2; fd++) {
        snprintf(path, sizeof(path), "/proc/1/fd/%d", fd);
        if (!denied(path, O_RDONLY)) return 6;
        snprintf(path, sizeof(path), "/proc/%ld/fd/%d", (long)getppid(), fd);
        if (!denied(path, O_RDONLY)) return 7;
    }
    for (int fd = 4; fd < 128; fd++) if (fcntl(fd, F_GETFD) != -1 || errno != EBADF) return 8;
    for (int fd = 1; fd <= 3; fd++) {
        char link[128];
        snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
        ssize_t count = readlink(path, link, sizeof(link) - 1);
        if (count < 0) return 9;
        link[count] = '\0';
        if (strncmp(link, "pipe:[", 6) != 0 && strncmp(link, "socket:[", 8) != 0) return 10;
    }
    FILE *network = fopen("/proc/net/dev", "r");
    if (!network) return 11;
    char line[512];
    while (fgets(line, sizeof(line), network)) {
        char *colon = strchr(line, ':');
        if (!colon) continue;
        *colon = '\0';
        char *name = line;
        while (*name == ' ' || *name == '\t') name++;
        if (strcmp(name, "lo") != 0) return 12;
    }
    fclose(network);
    if (!denied("/home", O_RDONLY | O_DIRECTORY)) return 13;
    puts("BOUNDARY_OK");
    return 0;
}
