#ifndef WL_PROCESS_OWNER_H
#define WL_PROCESS_OWNER_H

#include <sys/types.h>

// The exec handoff stays open through the trusted privilege wrapper
#define WL_EXEC_FD 7

int launch_target(int cgroup_procs, int control_fd, int status_fd, char **prefix,
                  char **target, pid_t *pid, int *handoff_fd);
int exec_target(int argc, char **argv);

#endif
