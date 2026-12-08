#include <stdlib.h>

typedef struct { int *data; } Box;

static void destroy_ptr(void *p) {
    free(p);
}

int main(void) {
    Box b;
    b.data = (int *)malloc(8 * sizeof(int));
    b.data[3] = 55;
    destroy_ptr(&b.data[3]);
    return 0;
}
