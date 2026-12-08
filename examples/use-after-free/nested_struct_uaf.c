#include <stdio.h>
#include <stdlib.h>

typedef struct { int *inner; int len; } Outer;

static void release_inner(Outer *o) {
    free(o->inner);
}

int main(void) {
    Outer *o = (Outer *)malloc(sizeof(Outer));
    o->inner = (int *)malloc(4 * sizeof(int));
    o->len = 4;
    o->inner[0] = 77;
    release_inner(o);
    int x = o->inner[0];
    printf("x=%d\n", x);
    free(o);
    return 0;
}
