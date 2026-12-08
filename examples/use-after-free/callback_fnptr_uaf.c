#include <stdio.h>
#include <stdlib.h>

typedef void (*free_cb)(void *);

static void invoke_cleanup(free_cb cb, void *p) {
    cb(p);
}

int main(void) {
    int *p = (int *)malloc(sizeof(int));
    *p = 123;
    invoke_cleanup(free, p);
    int v = *p;
    printf("v=%d\n", v);
    return 0;
}
