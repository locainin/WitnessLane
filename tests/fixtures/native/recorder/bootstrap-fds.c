#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <unistd.h>

#include "locks.h"
#include "witness.h"

static int descriptor_is_open(int fd) {
    if (fcntl(fd, F_GETFD) >= 0) return 1;
    return errno == EBADF ? 0 : -1;
}

int main(int argc, char **argv) {
    if (argc != 1) return 1;
    int fd3 = descriptor_is_open(3);
    int fd4 = descriptor_is_open(4);
    if (fd3 < 0 || fd4 < 0) return 2;

    // Observe ordinary allocation before any application descriptor is closed
    int first = open(argv[0], O_RDONLY);
    int second = open(argv[0], O_RDONLY);
    if (first < 0 || second < 0) return 3;
    if (printf("%d %d %d %d\n", fd3, fd4, first, second) < 0) return 4;

    witness_event(WITNESS_READ, "bootstrap", 29, 0);
    pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
    if (witness_mutex_lock(&mutex, "bootstrap") != 0) return 5;
    if (witness_mutex_unlock(&mutex, "bootstrap") != 0) return 6;
    if (close(first) != 0 || close(second) != 0) return 7;
    return 0;
}
