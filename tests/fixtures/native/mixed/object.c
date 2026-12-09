#include <stdint.h>
#include <stdio.h>

static uint32_t reserve = 4;
extern uint32_t bridge_step(uint32_t *, uint32_t (*)(uint32_t));

uint32_t host_adjust(uint32_t value) {
    return value + 3;
}

int main(void) {
    uint32_t before = reserve;
    reserve = before + 1;
    uint32_t first = bridge_step(&reserve, host_adjust);
    uint32_t second = bridge_step(&reserve, host_adjust);
    printf("before=%u first=%u second=%u final=%u\n", before, first, second, reserve);
    return before == 4 && first == 5 && second == 8 && reserve == 11 ? 0 : 1;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bridge_step(address: *mut u32, callback: extern "C" fn(u32) -> u32) -> u32 {
    let observed = unsafe { *address };
    let updated = callback(observed);
    unsafe { *address = updated; }
    observed
}
*/
