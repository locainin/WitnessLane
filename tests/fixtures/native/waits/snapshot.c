#define _GNU_SOURCE
#include <linux/futex.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static pthread_mutex_t first;
static pthread_mutex_t second;
static pthread_barrier_t ready;
static atomic_int spin = 1;
static atomic_int outside = 2;

struct locks { pthread_mutex_t *owned; pthread_mutex_t *requested; };

static void *wait_for_other(void *argument) {
  struct locks *locks = argument;
  if (pthread_mutex_lock(locks->owned)) return NULL;
  dprintf(STDOUT_FILENO, "%ld %p %zu %p\n", syscall(SYS_gettid),
          (void *)locks->owned, sizeof(*locks->owned), (void *)locks->requested);
  pthread_barrier_wait(&ready);
  pthread_mutex_lock(locks->requested);
  return NULL;
}

static void *keep_running(void *argument) {
  (void)argument;
  while (atomic_load_explicit(&spin, memory_order_relaxed)) {}
  return NULL;
}

static void *wait_outside(void *argument) {
  (void)argument;
  dprintf(STDOUT_FILENO, "%ld %p %zu %p\n", syscall(SYS_gettid),
          (void *)&outside, sizeof(outside), (void *)&outside);
  syscall(SYS_futex, &outside, FUTEX_WAIT_PRIVATE, 2, NULL, NULL, 0);
  return NULL;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  // A normal mutex makes the self-wait a defined blocking operation
  pthread_mutexattr_t attr;
  if (pthread_mutexattr_init(&attr) || pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_NORMAL) ||
      pthread_mutex_init(&first, &attr) || pthread_mutex_init(&second, &attr) ||
      pthread_mutexattr_destroy(&attr)) return 11;
  if (!strcmp(argv[1], "self") || !strcmp(argv[1], "fork") || !strcmp(argv[1], "no-wait")) {
    if (pthread_mutex_lock(&first)) return 3;
    pid_t descendant = 0;
    if (!strcmp(argv[1], "fork")) {
      descendant = fork();
      if (descendant < 0) return 8;
      if (descendant == 0) for (;;) pause();
    }
    dprintf(STDOUT_FILENO, "%ld %p %zu %p %ld\n", syscall(SYS_gettid),
            (void *)&first, sizeof(first), (void *)&first, (long)descendant);
    if (!strcmp(argv[1], "no-wait")) {
      for (;;) syscall(SYS_futex, &first, FUTEX_WAIT_PRIVATE, 0x1234, NULL, NULL, 0);
    }
    return pthread_mutex_lock(&first);
  }
  if (strcmp(argv[1], "cycle") && strcmp(argv[1], "cycle-spin") && strcmp(argv[1], "cycle-zombie") && strcmp(argv[1], "cycle-extra")) return 4;
  if (!strcmp(argv[1], "cycle-spin")) {
    pthread_t spinner;
    if (pthread_create(&spinner, NULL, keep_running, NULL)) return 9;
  }
  if (!strcmp(argv[1], "cycle-extra")) {
    pthread_t extra;
    if (pthread_create(&extra, NULL, wait_outside, NULL)) return 10;
  }
  static struct locks locks[] = {{&first, &second}, {&second, &first}};
  pthread_t threads[2];
  if (pthread_barrier_init(&ready, NULL, 2)) return 5;
  for (int i = 0; i < 2; i++) if (pthread_create(&threads[i], NULL, wait_for_other, &locks[i])) return 6;
  if (!strcmp(argv[1], "cycle-zombie")) pthread_exit(NULL);
  for (int i = 0; i < 2; i++) if (pthread_join(threads[i], NULL)) return 7;
  return 0;
}
