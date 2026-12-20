// pthread_once publishes the complete price table to both shoppers

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static pthread_once_t once = PTHREAD_ONCE_INIT;
static uint16_t prices[2];

extern void load_prices(uint16_t *prices);

static void initialize(void) {
    load_prices(prices);
}

static uint32_t subtotal(uint32_t quantity) {
    if (pthread_once(&once, initialize)) abort();
    return quantity * prices[0] + prices[1];
}

static void *shop(void *output) {
    *(uint32_t *)output = subtotal(3);
    return NULL;
}

int main(void) {
    uint32_t order = 0;
    pthread_t shopper;
    if (pthread_create(&shopper, NULL, shop, &order)) abort();
    uint32_t local = subtotal(2);
    if (pthread_join(shopper, NULL)) abort();
    return order == 375 && local == 255 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
/// # Safety
/// The initializer owns two aligned, writable price entries
#[unsafe(no_mangle)]
pub unsafe extern "C" fn load_prices(prices: *mut u16) {
    // SAFETY: neither shopper can access the entries until initialization returns
    unsafe {
        prices.write(120);
        prices.add(1).write(15);
    }
}
*/
