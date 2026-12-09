// Exercise loader events before and after program startup

#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <link.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/mount.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int constructor_status;

__attribute__((constructor)) static void load_before_main(void) {
    const char *path = getenv("WL_TEST_CONSTRUCTOR_MODULE");
    if (path == NULL) return;
    void *module = getenv("WL_TEST_NEW_NAMESPACE") != NULL
        ? dlmopen(LM_ID_NEWLM, path, RTLD_NOW | RTLD_LOCAL)
        : dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (module == NULL || dlclose(module) != 0) constructor_status = 1;
}

__attribute__((destructor)) static void load_after_main(void) {
    const char *path = getenv("WL_TEST_DESTRUCTOR_MODULE");
    if (path == NULL) return;
    void *module = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (module != NULL) (void)dlclose(module);
}

int main(int argc, char **argv) {
    (void)argc;
    if (getenv("LD_AUDIT") != NULL || constructor_status != 0) return 2;
    if (getenv("WL_TEST_ABORT") != NULL) {
        const struct rlimit limit = {0, 0};
        if (setrlimit(RLIMIT_CORE, &limit) != 0) return 3;
        abort();
    }
    if (getenv("WL_TEST_EXIT") != NULL) return 23;
    if (getenv("WL_TEST_RAW_EXIT") != NULL) _exit(0);
    if (getenv("WL_TEST_CHECK_BACKING") != NULL) {
        const char *scratch = getenv("WL_TEST_BACKING_PATH");
        if (scratch == NULL) return 45;
        char path[4096];
        int length = snprintf(path, sizeof(path), "%s/object-1", scratch);
        if (length < 0 || (size_t)length >= sizeof(path) || access(path, F_OK) == 0) return 46;
        length = snprintf(path, sizeof(path), "/proc/self/root%s/object-1", scratch);
        if (length < 0 || (size_t)length >= sizeof(path) || access(path, F_OK) == 0) return 47;
        length = snprintf(path, sizeof(path), "/proc/%ld/root%s/object-1", (long)getppid(), scratch);
        if (length < 0 || (size_t)length >= sizeof(path) || access(path, F_OK) == 0) return 48;
        FILE *mounts = fopen("/proc/self/mountinfo", "r");
        if (mounts == NULL) return 49;
        char *line = NULL;
        size_t allocated = 0;
        while (getline(&line, &allocated, mounts) >= 0) {
            if (strstr(line, scratch) != NULL) { free(line); fclose(mounts); return 50; }
        }
        free(line);
        if (fclose(mounts) != 0) return 51;
        DIR *descriptors = opendir("/proc/self/fd");
        if (descriptors == NULL) return 52;
        struct dirent *entry;
        while ((entry = readdir(descriptors)) != NULL) {
            length = snprintf(path, sizeof(path), "/proc/self/fd/%s", entry->d_name);
            if (length < 0 || (size_t)length >= sizeof(path)) { closedir(descriptors); return 53; }
            char destination[4096];
            const ssize_t size = readlink(path, destination, sizeof(destination) - 1);
            if (size < 0) continue;
            destination[size] = '\0';
            if (strstr(destination, scratch) != NULL) { closedir(descriptors); return 54; }
        }
        if (closedir(descriptors) != 0) return 55;
        puts("backing inaccessible");
        return 0;
    }
    const char *sentinel = getenv("WL_TEST_SENTINEL");
    if (sentinel != NULL) { puts(sentinel); return 0; }
    if (getenv("WL_TEST_DUMP_SELF") != NULL) {
        const int file = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
        if (file < 0) return 56;
        char bytes[4096];
        for (;;) {
            const ssize_t count = read(file, bytes, sizeof(bytes));
            if (count < 0 && errno == EINTR) continue;
            if (count < 0) return 57;
            if (count == 0) break;
            ssize_t offset = 0;
            while (offset < count) {
                const ssize_t written = write(STDOUT_FILENO, bytes + offset, (size_t)(count - offset));
                if (written < 0 && errno == EINTR) continue;
                if (written <= 0) return 58;
                offset += written;
            }
        }
        return close(file) == 0 ? 0 : 59;
    }
    if (getenv("WL_TEST_DLADDR") != NULL) {
        int (*self_function)(int, char **) = main;
        void *(*allocate)(size_t) = malloc;
        void *self_address = NULL, *libc_address = NULL;
        _Static_assert(sizeof(self_function) == sizeof(self_address), "function pointer size");
        _Static_assert(sizeof(allocate) == sizeof(libc_address), "function pointer size");
        memcpy(&self_address, &self_function, sizeof(self_address));
        memcpy(&libc_address, &allocate, sizeof(libc_address));
        Dl_info self, libc;
        if (!dladdr(self_address, &self) || !dladdr(libc_address, &libc) || !self.dli_fname || !libc.dli_fname) return 60;
        printf("self=%s\nlibc=%s\n", self.dli_fname, libc.dli_fname);
        return 0;
    }
    const char *wait_file = getenv("WL_TEST_WAIT_FILE");
    if (wait_file != NULL) {
        const char *fifo = getenv("WL_TEST_SIGNAL_FIFO");
        if (fifo == NULL || write(STDOUT_FILENO, "ready\n", 6) != 6) return 40;
        const int control = open(fifo, O_RDONLY | O_CLOEXEC);
        if (control < 0) return 44;
        char signal[2];
        if (read(control, signal, sizeof(signal)) != sizeof(signal) || close(control) != 0) return 41;
        const int file = open(wait_file, O_RDONLY | O_CLOEXEC);
        char value[16];
        if (file < 0) return 42;
        const ssize_t count = read(file, value, sizeof(value));
        if (count < 0 || close(file) != 0 || write(STDOUT_FILENO, value, (size_t)count) != count ||
            write(STDOUT_FILENO, "\n", 1) != 1) return 43;
        return 0;
    }
    const char *child_path = getenv("WL_TEST_CHILD_MODULE");
    if (child_path != NULL) {
        const pid_t child = fork();
        if (child == 0) {
            void *module = dlopen(child_path, RTLD_NOW | RTLD_LOCAL);
            if (module == NULL || dlclose(module) != 0) _exit(1);
            _exit(0);
        }
        int status;
        if (child < 0 || waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 6;
    }
    if (getenv("WL_TEST_DESCRIPTOR") != NULL) {
        if (fcntl(198, F_GETFD) >= 0) return 36;
        puts("audit descriptor closed");
        return 0;
    }
    if (getenv("WL_TEST_MUTATE") != NULL) {
        const char *path = getenv("WL_TEST_MUTATE_PATH");
        if (path == NULL) path = argv[0];
        const int write_fd = open(path, O_WRONLY | O_CLOEXEC);
        if (write_fd >= 0) { close(write_fd); return 31; }
        if (path != argv[0] && errno != EROFS) return 37;
        if (chmod(path, 0700) == 0) return 32;
        if (mount(NULL, path, NULL, MS_BIND | MS_REMOUNT, NULL) == 0) return 33;
        if (unshare(CLONE_NEWUSER | CLONE_NEWNS) != 0) return 35;
        if (mount(NULL, path, NULL, MS_BIND | MS_REMOUNT, NULL) == 0) return 34;
        const char *expected_hostname = getenv("WL_TEST_ETC_HOSTNAME");
        if (expected_hostname != NULL) {
            struct stat info;
            if (stat("/etc/ld.so.preload", &info) != 0 || !S_ISREG(info.st_mode) || info.st_size != 0) return 63;
            char hostname[128];
            const int file = open("/etc/hostname", O_RDONLY | O_CLOEXEC);
            if (file < 0) return 61;
            const ssize_t size = read(file, hostname, sizeof(hostname));
            if (size < 0 || close(file) != 0 || (size_t)size != strlen(expected_hostname) ||
                memcmp(hostname, expected_hostname, (size_t)size) != 0) return 62;
            const char *scratch = getenv("WL_TEST_ETC_SCRATCH");
            char upper[4096];
            if (scratch == NULL) return 64;
            const int length = snprintf(upper, sizeof(upper), "%s/upper/ld.so.preload", scratch);
            if (length < 0 || (size_t)length >= sizeof(upper) || access(upper, F_OK) == 0) return 65;
            struct stat etc_info, host_info;
            if (stat("/etc", &etc_info) != 0 || stat("/etc/hostname", &host_info) != 0) return 66;
            FILE *mounts = fopen("/proc/self/mountinfo", "r");
            if (mounts == NULL) return 67;
            char *line = NULL;
            size_t allocated = 0;
            int readonly_overlay = 0;
            while (getline(&line, &allocated, mounts) >= 0) {
                const char *entry = strstr(line, " /etc ro,");
                if (entry != NULL && strstr(entry, " - overlay ") != NULL) readonly_overlay = 1;
            }
            free(line);
            if (fclose(mounts) != 0 || !readonly_overlay) return 68;
            printf("etc-device=%llu\netc-inode=%llu\nhost-device=%llu\nhost-inode=%llu\nhost-mode=%o\n",
                   (unsigned long long)etc_info.st_dev, (unsigned long long)etc_info.st_ino,
                   (unsigned long long)host_info.st_dev, (unsigned long long)host_info.st_ino,
                   (unsigned int)(host_info.st_mode & 07777));
        }
        printf("writes and nested remount denied: %s\n", path);
        return 0;
    }
    if (getenv("WL_TEST_NAMESPACE") != NULL) {
        char userns[128], mountns[128];
        const ssize_t user_size = readlink("/proc/self/ns/user", userns, sizeof(userns) - 1);
        const ssize_t mount_size = readlink("/proc/self/ns/mnt", mountns, sizeof(mountns) - 1);
        if (user_size < 0 || mount_size < 0) return 5;
        userns[user_size] = '\0';
        mountns[mount_size] = '\0';
        printf("uid=%lu\ngid=%lu\nuserns=%s\nmountns=%s\n", (unsigned long)getuid(),
               (unsigned long)getgid(), userns, mountns);
        return 0;
    }
    if (getenv("WL_TEST_METADATA") != NULL) {
        struct stat info;
        if (stat(argv[0], &info) != 0) return 7;
        printf("device=%llu\ninode=%llu\nmode=%o\n", (unsigned long long)info.st_dev,
               (unsigned long long)info.st_ino, (unsigned int)(info.st_mode & 07777));
        return 0;
    }
    if (getenv("WL_TEST_IDENTITY") != NULL) {
        char executable[4096];
        const ssize_t size = readlink("/proc/self/exe", executable, sizeof(executable) - 1);
        const char *execfn = (const char *)getauxval(AT_EXECFN);
        if (size < 0 || execfn == NULL) return 4;
        executable[size] = '\0';
        printf("argv0=%s\nexecfn=%s\nexe=%s\n", argv[0], execfn, executable);
        return 0;
    }
    puts("target completed");
    return 0;
}
