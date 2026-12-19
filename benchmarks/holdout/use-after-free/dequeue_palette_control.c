// Popping a queue node transfers its record to the consumer before destroying the node

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct node {
    uint8_t *record;
    struct node *next;
};

extern void palette(uint8_t *base);

int main(void) {
    const uint8_t input[] = {3, 1, 0, 1, 2, 0, 2};
    const uint8_t expected[] = {250, 60, 20, 60, 140, 20, 140};

    struct node *head = NULL;
    struct node **tail = &head;
    for (size_t i = 0; i < 2; ++i) {
        struct node *next = malloc(sizeof *next);
        if (!next) abort();
        next->record = malloc(7);
        if (!next->record) abort();
        memcpy(next->record, input, 7);
        next->next = NULL;
        *tail = next;
        tail = &next->next;
    }
    while (head) {
        struct node *node = head;
        head = node->next;
        uint8_t *record = node->record;
        free(node);
        palette(record);
        if (memcmp(record, expected, 7) != 0) abort();
        free(record);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn palette(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Resolve indexed colors through a brightness palette
    let colors = [20, 60, 140, 250];
    for index in data {
        *index = colors[usize::from(*index)];
    }
}
*/
