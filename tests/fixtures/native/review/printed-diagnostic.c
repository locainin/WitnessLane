#include <stdio.h>

int main(void) {
    fputs("WARNING: ThreadSanitizer: data race (pid=123)\n"
          "  Write of size 4 at 0x1234 by thread T1:\n"
          "    #0 writer example.c:1:5 (program+0x123)\n\n"
          "  Previous read of size 4 at 0x1234 by main thread:\n"
          "    #0 main example.c:2:5 (program+0x456)\n\n"
          "SUMMARY: ThreadSanitizer: data race example.c:1:5 in writer\n", stderr);
    return 0;
}
