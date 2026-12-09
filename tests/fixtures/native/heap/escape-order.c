#include <stdint.h>
#include <stdlib.h>

static void *volatile saved;

// Keep the helper's effects opaque to the local pointer proof
__attribute__((noinline)) static void observe(void *pointer) {
  saved = pointer;
}

// The caller cannot assume this helper keeps the allocation alive
__attribute__((noinline)) static void maybe_release(void *pointer, int release) {
  if (release) free(pointer);
  else saved = pointer;
}

static int control(void) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  *pointer = 11;
  uint64_t result = *pointer;
  free((void *)pointer);
  return result != 11;
}

static int later_observe(void) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  *pointer = 11;
  uint64_t result = *pointer;
  observe((void *)pointer);
  *pointer = 12;
  result += *pointer;
  free((void *)pointer);
  return result != 23;
}

static int later_release(int release) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  *pointer = 11;
  uint64_t result = *pointer;
  maybe_release((void *)pointer, release);
  if (!release) {
    *pointer = 12;
    result += *pointer;
    free((void *)pointer);
  }
  return result != (release ? 11U : 23U);
}

static int branch(int escape) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  uint64_t result = 0;
  if (escape) observe((void *)pointer);
  else {
    *pointer = 11;
    result = *pointer;
  }
  *pointer = 12;
  result += *pointer;
  free((void *)pointer);
  return result != (escape ? 12U : 23U);
}

static int branch_release(int escape) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  *pointer = 11;
  uint64_t result = *pointer;
  if (!escape) {
    free((void *)pointer);
    return result != 11;
  }
  observe((void *)pointer);
  free((void *)pointer);
  return result != 11;
}

static int loop(void) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  *pointer = 11;
  uint64_t result = *pointer;
  for (unsigned index = 0; index < 2; ++index) {
    *pointer = index + 1;
    result += *pointer;
    observe((void *)pointer);
  }
  free((void *)pointer);
  return result != 14;
}

static int reordered(void) {
  volatile uint64_t *pointer;
  uint64_t result;
  goto allocate;
access:
  *pointer = 11;
  result = *pointer;
  goto escape;
allocate:
  pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  goto access;
escape:
  observe((void *)pointer);
  free((void *)pointer);
  return result != 11;
}

static int nullable_merge(int choose) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  volatile uint64_t *alias = choose ? pointer : NULL;
  uint64_t result = 0;
  if (alias) {
    *alias = 11;
    result = *alias;
  }
  observe((void *)pointer);
  free((void *)pointer);
  return result != (choose ? 11U : 0U);
}

static int mixed_merge(int choose) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  *pointer = 11;
  uint64_t result = *pointer;
  volatile uint64_t local = 0;
  volatile uint64_t *alias = choose ? pointer : &local;
  *alias = 12;
  result += *pointer;
  free((void *)pointer);
  return result != (choose ? 23U : 22U);
}

static int mixed_escape(int choose) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  *pointer = 11;
  uint64_t result = *pointer;
  volatile uint64_t local = 0;
  volatile uint64_t *alias = choose ? pointer : &local;
  observe((void *)alias);
  *pointer = 12;
  result += *pointer;
  free((void *)pointer);
  return result != 23;
}

static int unreachable_predecessor(void) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  if (0) goto escape;
  goto access;
escape:
  observe((void *)pointer);
access:
  *pointer = 11;
  uint64_t result = *pointer;
  free((void *)pointer);
  return result != 11;
}

static int unreachable_branch(int choose) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  if (0) goto escape;
  goto access;
escape:
  if (choose) observe((void *)pointer);
  else observe((void *)pointer);
access:
  *pointer = 11;
  uint64_t result = *pointer;
  free((void *)pointer);
  return result != 11;
}

static int unreachable_loop(int repeat) {
  volatile uint64_t *pointer = malloc(sizeof(*pointer));
  if (!pointer) return 1;
  if (0) goto escape;
  goto access;
escape:
  observe((void *)pointer);
  if (repeat) goto escape;
access:
  *pointer = 11;
  uint64_t result = *pointer;
  free((void *)pointer);
  return result != 11;
}

static int separate_allocations(int escape_second) {
  volatile uint64_t *first = malloc(sizeof(*first));
  if (!first) return 1;
  volatile uint64_t *second = malloc(sizeof(*second));
  if (!second) {
    free((void *)first);
    return 1;
  }
  if (0) goto dead;
  goto access;
dead:
  observe((void *)first);
access:
  *first = 11;
  *second = 21;
  if (escape_second) observe((void *)second);
  *first = 12;
  *second = 22;
  uint64_t result = *first + *second;
  free((void *)first);
  free((void *)second);
  return result != 34;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  int result;
  switch (argv[1][0]) {
    case 'c': result = control(); break;
    case 'o': result = later_observe(); break;
    case 'f': result = later_release(0); break;
    case 'r': result = later_release(1); break;
    case 'b': result = branch(0); break;
    case 'e': result = branch(1); break;
    case 'd': result = branch_release(0); break;
    case 'q': result = branch_release(1); break;
    case 'l': result = loop(); break;
    case 'g': result = reordered(); break;
    case 'n': result = nullable_merge(1); break;
    case 'z': result = nullable_merge(0); break;
    case 'm': result = mixed_merge(1); break;
    case 's': result = mixed_merge(0); break;
    case 'x': result = mixed_escape(1); break;
    case 'y': result = mixed_escape(0); break;
    case 'u': result = unreachable_predecessor(); break;
    case 'h': result = unreachable_branch(1); break;
    case 'i': result = unreachable_loop(1); break;
    case 'v': result = separate_allocations(1); break;
    case 'w': result = separate_allocations(0); break;
    default: result = 2; break;
  }
  return result;
}
