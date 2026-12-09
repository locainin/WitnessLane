#define _GNU_SOURCE
#include <dlfcn.h>
#include <link.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

const void *witness_function_provider(const void *representation, size_t size) {
    const void *address = NULL;
    Dl_info info;
    if (size != sizeof(address)) return NULL;
    memcpy(&address, representation, size);
    return dladdr(address, &info) ? info.dli_fbase : NULL;
}

#include "libc-build-id.h"

int __wrap_dl_iterate_phdr(int (*callback)(struct dl_phdr_info *, size_t, void *), void *context) {
    (void)callback;
    (void)context;
    abort();
}

static void put32(unsigned char *bytes, uint32_t value) {
    for (unsigned i = 0; i < 4; ++i) bytes[i] = (unsigned char)(value >> (i * 8));
}

static int note_cases(void) {
    unsigned char note[36] = {0};
    put32(note, 4);
    put32(note + 4, 20);
    put32(note + 8, NT_GNU_BUILD_ID);
    note[12] = 'G'; note[13] = 'N'; note[14] = 'U';
    for (unsigned i = 0; i < 20; ++i) note[16 + i] = (unsigned char)i;
    struct witness_build_id result = {0};
    if (!witness_read_build_id_notes(note, sizeof(note), &result) || result.found != 1 ||
        strcmp(result.text, "000102030405060708090a0b0c0d0e0f10111213") != 0) return 1;
    if (witness_read_build_id_notes(note, sizeof(note), &result)) return 2;
    for (size_t length = 0; length < sizeof(note); ++length) {
        result = (struct witness_build_id){0};
        if (witness_read_build_id_notes(note, length, &result) && result.found) return 3;
    }
    result = (struct witness_build_id){0};
    put32(note, UINT32_MAX);
    if (witness_read_build_id_notes(note, sizeof(note), &result)) return 4;
    put32(note, 4);
    put32(note + 4, UINT32_MAX);
    if (witness_read_build_id_notes(note, sizeof(note), &result)) return 5;
    put32(note + 4, 15);
    if (witness_read_build_id_notes(note, sizeof(note), &result)) return 6;
    put32(note + 4, 20);
    note[15] = 'X';
    result = (struct witness_build_id){0};
    if (!witness_read_build_id_notes(note, sizeof(note), &result) || result.found) return 7;
    return 0;
}

static int image_cases(void) {
    unsigned char note[36] = {0};
    put32(note, 4); put32(note + 4, 20); put32(note + 8, NT_GNU_BUILD_ID);
    note[12] = 'G'; note[13] = 'N'; note[14] = 'U';
    ElfW(Phdr) headers[3] = {0};
    headers[0].p_type = PT_LOAD; headers[0].p_flags = PF_R; headers[0].p_memsz = sizeof(note);
    headers[1].p_type = PT_NOTE; headers[1].p_filesz = sizeof(note); headers[1].p_memsz = sizeof(note);
    struct dl_phdr_info image = {0};
    image.dlpi_addr = (ElfW(Addr))(uintptr_t)note;
    image.dlpi_phdr = headers; image.dlpi_phnum = 2;
    struct witness_loaded_build_id state = { .base = (uintptr_t)note };
    if (witness_visit_loaded_build_id(&image, sizeof(image), &state) || state.invalid || state.result.found != 1U) return 20;
    state = (struct witness_loaded_build_id){ .base = (uintptr_t)note };
    headers[1].p_type = PT_NULL;
    if (witness_visit_loaded_build_id(&image, sizeof(image), &state) || state.result.found) return 21;
    headers[1].p_type = PT_NOTE;
    headers[0].p_flags = 0;
    state = (struct witness_loaded_build_id){ .base = (uintptr_t)note };
    if (!witness_visit_loaded_build_id(&image, sizeof(image), &state) || !state.invalid) return 22;
    headers[0].p_flags = PF_R;
    headers[1].p_memsz = 1;
    state = (struct witness_loaded_build_id){ .base = (uintptr_t)note };
    if (!witness_visit_loaded_build_id(&image, sizeof(image), &state) || !state.invalid) return 23;
    headers[1].p_memsz = sizeof(note);
    headers[1].p_vaddr = UINTPTR_MAX;
    state = (struct witness_loaded_build_id){ .base = (uintptr_t)note };
    if (!witness_visit_loaded_build_id(&image, sizeof(image), &state) || !state.invalid) return 24;
    headers[1].p_vaddr = 0;
    headers[2] = headers[1]; image.dlpi_phnum = 3;
    state = (struct witness_loaded_build_id){ .base = (uintptr_t)note };
    if (!witness_visit_loaded_build_id(&image, sizeof(image), &state) || !state.invalid) return 25;
    state = (struct witness_loaded_build_id){ .base = (uintptr_t)note };
    if (!witness_visit_loaded_build_id(&image, 1, &state) || !state.invalid) return 26;
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 2) return 10;
    if (strcmp(argv[1], "notes") == 0) {
        int notes = note_cases();
        return notes ? notes : image_cases();
    }
    void *handle = dlopen("libc.so.6", RTLD_NOLOAD | RTLD_LAZY);
    struct link_map *image = NULL;
    if (!handle || dlinfo(handle, RTLD_DI_LINKMAP, &image) || !image) return 11;
    char build_id[129] = {0};
    if (strcmp(argv[1], "foreign") == 0) {
        // The executable also has notes, but it does not own the libc iterator
        const void *foreign = witness_function_provider(
            &(__typeof__(__wrap_dl_iterate_phdr) *){__wrap_dl_iterate_phdr}, sizeof(&__wrap_dl_iterate_phdr));
        if (!foreign || foreign == (const void *)(uintptr_t)image->l_addr) return 16;
        return witness_libc_build_id(foreign, build_id) ? 17 : 0;
    }
    int success = witness_libc_build_id((const void *)(uintptr_t)image->l_addr, build_id);
    if (strcmp(argv[1], "interposed") == 0) return success ? 12 : 0;
    if (!success) return 13;
    if (printf("%s\n%s\n", build_id, image->l_name) < 0) return 14;
    return dlclose(handle) == 0 ? 0 : 15;
}
