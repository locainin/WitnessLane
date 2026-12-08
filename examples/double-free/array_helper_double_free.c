#include <stdlib.h>

static void release_slot(int **arr, int idx) {
    free(arr[idx]);
}

int main(void) {
    int *slots[2];
    slots[0] = (int *)malloc(sizeof(int));
    slots[1] = (int *)malloc(sizeof(int));
    *slots[0] = 1;
    *slots[1] = 2;
    release_slot(slots, 1);
    release_slot(slots, 1);
    free(slots[0]);
    return 0;
}
