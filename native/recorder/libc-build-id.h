#ifndef WITNESS_LIBC_BUILD_ID_H
#define WITNESS_LIBC_BUILD_ID_H

// Reads the build ID only from the already loaded, verified libc object
// Leaves the receipt absent if a note or its mapped range is ambiguous

#include <elf.h>
#include <link.h>
#include <stddef.h>
#include <stdint.h>

#define WITNESS_BUILD_ID_BYTES 64U
#define WITNESS_NOTE_BYTES 65536U

struct witness_build_id {
    unsigned found;
    char text[WITNESS_BUILD_ID_BYTES * 2U + 1U];
};

static uint32_t witness_note_u32(const unsigned char *bytes) {
    return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8U) |
        ((uint32_t)bytes[2] << 16U) | ((uint32_t)bytes[3] << 24U);
}

static int witness_read_build_id_notes_aligned(const unsigned char *bytes, size_t length, size_t align,
                                               struct witness_build_id *result) {
    static const char digits[] = "0123456789abcdef";
    if (length > WITNESS_NOTE_BYTES || (align != 4U && align != 8U)) return 0;
    size_t mask = align - 1U;
    size_t offset = 0;
    while (offset < length) {
        if (length - offset < 12U) return 0;
        uint32_t name_length = witness_note_u32(bytes + offset);
        uint32_t value_length = witness_note_u32(bytes + offset + 4U);
        uint32_t type = witness_note_u32(bytes + offset + 8U);
        size_t name_offset = offset + 12U;
        if ((size_t)name_length > length - name_offset) return 0;
        // Honor PT_NOTE p_align (4 for standard GNU notes, 8 for 64-bit property notes)
        size_t value_offset = (name_offset + (size_t)name_length + mask) & ~mask;
        if (value_offset > length || (size_t)value_length > length - value_offset) return 0;
        size_t next_offset = (value_offset + (size_t)value_length + mask) & ~mask;
        if (next_offset > length) return 0;
        const unsigned char *name = bytes + name_offset;
        if (name_length == 4U && name[0] == 'G' && name[1] == 'N' && name[2] == 'U' && name[3] == 0 &&
            type == NT_GNU_BUILD_ID) {
            const unsigned char *value = bytes + value_offset;
            if (result->found || value_length < 16U || value_length > WITNESS_BUILD_ID_BYTES) return 0;
            for (size_t i = 0; i < value_length; ++i) {
                result->text[i * 2U] = digits[value[i] >> 4U];
                result->text[i * 2U + 1U] = digits[value[i] & 15U];
            }
            result->text[(size_t)value_length * 2U] = '\0';
            result->found = 1U;
        }
        offset = next_offset;
    }
    return 1;
}

static inline int witness_read_build_id_notes(const unsigned char *bytes, size_t length, struct witness_build_id *result) {
    return witness_read_build_id_notes_aligned(bytes, length, 4U, result);
}

struct witness_loaded_build_id {
    uintptr_t base;
    unsigned matches;
    int invalid;
    struct witness_build_id result;
};

static int witness_note_is_readable(const struct dl_phdr_info *image, const ElfW(Phdr) *note) {
    if (note->p_filesz > note->p_memsz || note->p_filesz > WITNESS_NOTE_BYTES) return 0;
    for (size_t i = 0; i < image->dlpi_phnum; ++i) {
        const ElfW(Phdr) *load = &image->dlpi_phdr[i];
        if (load->p_type != PT_LOAD || !(load->p_flags & PF_R) || note->p_vaddr < load->p_vaddr) continue;
        ElfW(Addr) offset = note->p_vaddr - load->p_vaddr;
        if (offset <= load->p_memsz && note->p_filesz <= load->p_memsz - offset) return 1;
    }
    return 0;
}

static int witness_visit_loaded_build_id(struct dl_phdr_info *image, size_t size, void *context) {
    struct witness_loaded_build_id *state = context;
    if (size < offsetof(struct dl_phdr_info, dlpi_phnum) + sizeof(image->dlpi_phnum)) {
        state->invalid = 1;
        return 1;
    }
    if ((uintptr_t)image->dlpi_addr != state->base) return 0;
    if (++state->matches != 1U || !image->dlpi_phdr || image->dlpi_phnum > 4096U) {
        state->invalid = 1;
        return 1;
    }
    for (size_t i = 0; i < image->dlpi_phnum; ++i) {
        const ElfW(Phdr) *note = &image->dlpi_phdr[i];
        if (note->p_type != PT_NOTE || note->p_filesz == 0U) continue;
        if (!witness_note_is_readable(image, note) || note->p_vaddr > UINTPTR_MAX - state->base) {
            state->invalid = 1;
            return 1;
        }
        uintptr_t address = state->base + (uintptr_t)note->p_vaddr;
        int ok = note->p_align == 8U
            ? witness_read_build_id_notes_aligned((const unsigned char *)address, (size_t)note->p_filesz, 8U, &state->result)
            : witness_read_build_id_notes((const unsigned char *)address, (size_t)note->p_filesz, &state->result);
        if (note->p_filesz > UINTPTR_MAX - address || !ok) {
            state->invalid = 1;
            return 1;
        }
    }
    return 0;
}

static int witness_libc_build_id(const void *base, char output[WITNESS_BUILD_ID_BYTES * 2U + 1U]) {
    if (!base || witness_function_provider(&(__typeof__(dl_iterate_phdr) *){dl_iterate_phdr}, sizeof(&dl_iterate_phdr)) != base) return 0;
    struct witness_loaded_build_id state = { .base = (uintptr_t)base };
    if (dl_iterate_phdr(witness_visit_loaded_build_id, &state) != 0 || state.invalid ||
        state.matches != 1U || state.result.found != 1U) return 0;
    for (size_t i = 0; i < sizeof(state.result.text); ++i) output[i] = state.result.text[i];
    return 1;
}

#endif
