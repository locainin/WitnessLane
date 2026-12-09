#include <stdio.h>
#include <sys/prctl.h>
#include <unistd.h>

static volatile char marker[] = "GUEST_PTRACE_OK";

int main(int argc, char **argv) {
    (void)argv;
    if (argc > 1 && prctl(PR_SET_DUMPABLE, 0) != 0) return 1;
    printf("%p %d\n", (void *)marker, prctl(PR_GET_DUMPABLE));
    fflush(stdout);
    for (;;) pause();
}
