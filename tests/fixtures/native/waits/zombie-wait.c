#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t first;
static pthread_mutex_t second;
static pthread_barrier_t gate;
static pthread_barrier_t start;
static pthread_t leader;

static void *worker_one(void *unused) {
  (void)unused;
  // The leader must finish before the cycle can form
  if (pthread_join(leader, NULL) != 0) abort();
  pthread_barrier_wait(&start);
  if (pthread_mutex_lock(&first) != 0) abort();
  // Each worker holds one mutex before requesting the other
  pthread_barrier_wait(&gate);
  if (pthread_mutex_lock(&second) != 0) abort();
  if (pthread_mutex_unlock(&second) != 0) abort();
  if (pthread_mutex_unlock(&first) != 0) abort();
  return NULL;
}

static void *worker_two(void *unused) {
  (void)unused;
  pthread_barrier_wait(&start);
  if (pthread_mutex_lock(&second) != 0) abort();
  pthread_barrier_wait(&gate);
  if (pthread_mutex_lock(&first) != 0) abort();
  if (pthread_mutex_unlock(&first) != 0) abort();
  if (pthread_mutex_unlock(&second) != 0) abort();
  return NULL;
}

int main(void) {
  pthread_t workers[2];
  leader = pthread_self();
  if (pthread_mutex_init(&first, NULL) != 0 || pthread_mutex_init(&second, NULL) != 0 ||
      pthread_barrier_init(&gate, NULL, 2) != 0 || pthread_barrier_init(&start, NULL, 2) != 0) abort();
  if (pthread_create(&workers[0], NULL, worker_one, NULL) != 0 ||
      pthread_create(&workers[1], NULL, worker_two, NULL) != 0) abort();
  pthread_exit(NULL);
}
