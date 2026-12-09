#define _DEFAULT_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile unsigned delayed_value;

int main(void) {
    // The dormant path keeps the same compiler inventory without creating a child
    if (!getenv("WL_RUN_DAEMON")) return 0;
    int ready[2];
    if (pipe(ready) != 0) return 1;
    pid_t launcher = fork();
    if (launcher < 0) return 2;
    if (launcher == 0) {
        close(ready[0]);
        if (daemon(1, 1) != 0) _exit(3);
        // Always leave the escaped process on a bounded lifetime
        alarm(10);
        close(STDOUT_FILENO);
        close(STDERR_FILENO);
        pid_t child = getpid();
        if (write(ready[1], &child, sizeof(child)) != sizeof(child)) _exit(4);
        close(ready[1]);
        // Wait until the collector has returned before writing another observation
        const char *release = getenv("WL_RELEASE_FILE");
        while (access(release, F_OK) != 0) usleep(10000);
        delayed_value = 17;
        const char *temporary = getenv("WL_TEMP_FILE");
        int done = open(temporary, O_WRONLY | O_CREAT | O_EXCL, 0600);
        if (done >= 0) {
            (void)write(done, "done", 4);
            close(done);
            if (rename(temporary, getenv("WL_DONE_FILE")) != 0) _exit(5);
        }
        _exit(done < 0 ? 5 : 0);
    }
    close(ready[1]);
    pid_t child;
    if (read(ready[0], &child, sizeof(child)) != sizeof(child)) return 6;
    close(ready[0]);
    int status;
    if (waitpid(launcher, &status, 0) != launcher || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 7;
    printf("%ld\n", (long)child);
    return 0;
}
