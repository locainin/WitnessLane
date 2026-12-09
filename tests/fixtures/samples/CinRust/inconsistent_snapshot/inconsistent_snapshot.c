// Rust combines a pre-transfer C balance with a post-transfer C balance.
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_snapshot_gate(void);
extern uint32_t mx_snapshot_read(uint32_t (*first)(void), uint32_t (*second)(void));
static pthread_mutex_t account = PTHREAD_MUTEX_INITIALIZER;
static uint32_t checking = 100, savings = 0;
static void checked(int status) { if (status != 0) abort(); }
static uint32_t checking_balance(void) {
    checked(pthread_mutex_lock(&account));
    uint32_t value = checking;
    checked(pthread_mutex_unlock(&account));
    return value;
}
static uint32_t savings_balance(void) {
    checked(pthread_mutex_lock(&account));
    uint32_t value = savings;
    checked(pthread_mutex_unlock(&account));
    return value;
}
static void *transfer(void *unused) {
    (void)unused;
    mx_snapshot_gate();
    checked(pthread_mutex_lock(&account));
    checking = 0;
    savings = 100;
    checked(pthread_mutex_unlock(&account));
    mx_snapshot_gate();
    return NULL;
}
int main(void) {
    pthread_t writer;
    checked(pthread_create(&writer, NULL, transfer, NULL));
    uint32_t total = mx_snapshot_read(checking_balance, savings_balance);
    checked(pthread_join(writer, NULL));
    printf("snapshot=%u actual_total=100\n", (unsigned)total);
    return total == 100 ? EXIT_SUCCESS : EXIT_FAILURE;
}

/* RUST
use std::sync::Barrier;
static TRANSFER: Barrier = Barrier::new(2);
/// Coordinates the reader with the separately locked transfer.
// ABI: This symbol is unique and its C signature is identical.
#[unsafe(no_mangle)]
pub extern "C" fn mx_snapshot_gate() {
    TRANSFER.wait();
}
/// Combines separately protected reads from different moments.
#[must_use]
// ABI: Both arguments are valid C-ABI callbacks with no arguments.
#[unsafe(no_mangle)]
pub extern "C" fn mx_snapshot_read(
    first: extern "C" fn() -> u32,
    second: extern "C" fn() -> u32,
) -> u32 {
    let before = first();
    mx_snapshot_gate();
    mx_snapshot_gate();
    before.wrapping_add(second())
}
END RUST */
