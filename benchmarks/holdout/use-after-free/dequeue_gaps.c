// The queue reads the completed job through the old node after popping it

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct node {
    uint8_t *record;
    struct node *next;
};

extern void gaps(uint8_t *base);

int main(void) {
    const uint8_t input[] = {15, 0, 23, 17, 0, 9, 0, 41};
    const uint8_t expected[] = {15, 19, 23, 17, 13, 9, 25, 41};

    struct node *head = NULL;
    struct node **tail = &head;
    for (size_t i = 0; i < 2; ++i) {
        struct node *next = malloc(sizeof *next);
        if (!next) abort();
        next->record = malloc(8);
        if (!next->record) abort();
        memcpy(next->record, input, 8);
        next->next = NULL;
        *tail = next;
        tail = &next->next;
    }
    while (head) {
        struct node *node = head;
        head = node->next;
        uint8_t *record = node->record;
        free(node);
        gaps(record);
        if (memcmp(record, expected, 8) != 0) abort();
        // INTENTIONAL UB: the payload survived the pop but its node did not
        uint8_t *volatile completed = node->record;
        (void)completed;
        free(record);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gaps(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Interpolate isolated missing readings between known neighbors
    for i in 1..data.len() - 1 {
        if data[i] == 0 {
            data[i] = data[i - 1].midpoint(data[i + 1]);
        }
    }
}
*/
