// Popping a queue node transfers its record to the consumer before destroying the node

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct node {
    uint8_t *record;
    struct node *next;
};

extern void transpose(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8, 9};
    const uint8_t expected[] = {1, 4, 7, 2, 5, 8, 3, 6, 9};

    struct node *head = NULL;
    struct node **tail = &head;
    for (size_t i = 0; i < 2; ++i) {
        struct node *next = malloc(sizeof *next);
        if (!next) abort();
        next->record = malloc(9);
        if (!next->record) abort();
        memcpy(next->record, input, 9);
        next->next = NULL;
        *tail = next;
        tail = &next->next;
    }
    while (head) {
        struct node *node = head;
        head = node->next;
        uint8_t *record = node->record;
        free(node);
        transpose(record);
        if (memcmp(record, expected, 9) != 0) abort();
        free(record);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 9 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpose(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 9]>() };
    // Transpose the square tile across its main diagonal
    for i in 0..3 {
        for j in 0..i {
            data.swap(3 * i + j, 3 * j + i);
        }
    }
}
*/
