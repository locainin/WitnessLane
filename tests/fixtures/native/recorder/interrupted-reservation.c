#define _GNU_SOURCE
#include <signal.h>
#include <stddef.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#include "transport.h"
#include "witness.h"

static volatile sig_atomic_t child_returned;
static char *volatile pending_value;

static void fork_during_write(int signal_number) {
    (void)signal_number;
    // The compiler normally inserts this marker before the fork call
    __wl_mark_process_boundary();
    pid_t child = fork();
    if (child < 0) _exit(2);
    if (child == 0) {
        pending_value[0] = '2';
        child_returned = 1;
        return;
    }
    int status;
    if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) _exit(3);
    // Keep the parent from overwriting the record the child just committed
    _exit(0);
}

// Called only by the test copy of the transport after reserving a slot
void reservation_interrupt(const char *data, size_t length) {
    static const char kind[] = "\"kind\":\"valueread\"";
    static const char value[] = "\"value\":\"1\"";
    if (!memmem(data, length, kind, sizeof(kind) - 1)) return;
    char *field = memmem(data, length, value, sizeof(value) - 1);
    if (!field) return;
    pending_value = field + sizeof("\"value\":\"") - 1;
    if (raise(SIGUSR1) != 0) _exit(4);
}

int main(void) {
    struct sigaction action = { .sa_handler = fork_during_write };
    if (sigemptyset(&action.sa_mask) != 0 || sigaction(SIGUSR1, &action, NULL) != 0) return 1;
    witness_event(WITNESS_READ, "forkrace", 1, 0);
    _exit(child_returned ? 0 : 5);
}
