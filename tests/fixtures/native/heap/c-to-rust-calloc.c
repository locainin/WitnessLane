#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern uint32_t qualify_scale(uint32_t *number);

int main(void) {
  // Keep the live allocation local to this thread
  uint32_t *number = calloc(1, sizeof(*number));
  if (number == NULL) return 2;

  *number = 37;

  const char *fault = getenv("WL_HEAP_FAULT");
  int uaf = fault != NULL && strcmp(fault, "uaf") == 0;
  int repeated = fault != NULL && strcmp(fault, "double-free") == 0;
  int interior = fault != NULL && strcmp(fault, "invalid-free") == 0;

  int correct = 0;
  // Both orders execute the same foreign access and release sites
  for (int phase = 0; phase < 2; ++phase) {
    if (phase == (uaf ? 0 : 1)) {
      int releases = repeated ? 2 : 1;
      for (int index = 0; index < releases; ++index) {
        // Only the fault mode supplies an interior or previously released pointer
        free((uint8_t *)number + (interior ? 1 : 0));
      }
    } else {
      uint32_t result = qualify_scale(number);
      correct = result == 113;
    }
  }
  if (uaf || repeated || interior) return 0;

  puts(correct ? "c-rust=113" : "c-rust=unexpected");
  return correct ? 0 : 1;
}

/*
/// Updates a live C allocation for the duration of this call
///
/// # Safety
/// `number` must point to an initialized and writable `u32`
#[unsafe(no_mangle)]
pub unsafe extern "C" fn qualify_scale(number: *mut u32) -> u32 {
    // SAFETY: The caller lends one initialized value until this function returns
    unsafe {
        let value = *number;
        *number = value.wrapping_mul(3).wrapping_add(2);
        *number
    }
}
*/
