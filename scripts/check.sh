#!/usr/bin/env bash
# Separate original scanner commands from a documented FFI-aware configuration.
set -euo pipefail
umask 077
root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
usage() {
    printf '%s\n' \
        'Usage: ./scripts/check.sh {native|sanitizers|cppcheck|cppcheck-raw|clippy|clippy-core|clippy-focused}' \
        '       ./scripts/check.sh cppcheck-source-raw SOURCE_DIRECTORY' >&2
}
[[ $# -ge 1 ]] || { usage; exit 2; }
mode=$1
if [[ $mode == cppcheck-source-raw ]]; then
    [[ $# == 2 ]] || { usage; exit 2; }
    command -v cppcheck >/dev/null || { echo 'cppcheck is not installed' >&2; exit 2; }
    [[ -d $2 ]] || { echo 'source directory does not exist' >&2; exit 2; }
    # The caller selects the source export so private local files are not scanned
    cd -- "$2"
    # Preserve the requested command, output, and exit status
    exec cppcheck . --enable=all --inconclusive --std=c11 --check-level=exhaustive --quiet --error-exitcode=1 --suppress=missingIncludeSystem --suppress=checkersReport -I include
fi
[[ $# == 1 ]] || { usage; exit 2; }
case "$mode" in
    native)
        cd -- "$root"
        c_sources=(native/recorder/witness.c native/recorder/witness-events.c native/recorder/transport.c
                   native/generic/locks.c native/generic/lock-threads.c native/generic/lock-barriers.c
                   tools/capture/llvm-observer/native-bridge.c)
        includes=(-I native/recorder -I native/generic)
        warning_flags=(-Wall -Wextra -Wpedantic -Wconversion -Wshadow -Wformat=2 -Werror)
        clang -std=c11 "${warning_flags[@]}" -pthread "${includes[@]}" -fsyntax-only "${c_sources[@]}"
        if [[ -f native/worker/process-owner.c ]]; then
            clang -std=c11 "${warning_flags[@]}" -I native/worker -fsyntax-only \
                native/worker/process-owner.c native/worker/process-owner-launch.c
        fi
        # Descriptor values only select the production code paths for syntax checks
        clang -std=c11 "${warning_flags[@]}" -DWL_LOADER_AUDIT_FD=1 -DWL_AUDIT_CONTROL_FD=2 \
            -fsyntax-only native/loader-audit/observer.c
        llvm_cxxflags=$(llvm-config --cxxflags)
        read -r -a llvm_flags <<< "$llvm_cxxflags"
        clang++ "${llvm_flags[@]}" -std=c++17 "${warning_flags[@]}" -fsyntax-only tools/capture/llvm-observer/pass.cpp
        # Exported hooks are called by generated IR, rewritten source, or Rust FFI
        flags=(--enable=all --inconclusive --std=c11 --check-level=exhaustive
               --quiet --error-exitcode=1 --suppress=missingIncludeSystem --suppress=checkersReport
               --platform=unix64 -D__GLIBC__=2 -D__linux__=1 -D__x86_64__=1 -D__CPPCHECK__=1
               --library=posix --library=native/capture-abi.cfg)
        cppcheck "${c_sources[@]}" "${includes[@]}" "${flags[@]}"
        if [[ -f native/worker/process-owner.c ]]; then
            cppcheck native/worker/process-owner.c native/worker/process-owner-launch.c -I native/worker "${flags[@]}"
            # glibc <link.h> fixes the non-const la_* callback parameter signatures
            cppcheck native/loader-audit/observer.c -DWL_LOADER_AUDIT_FD=1 -DWL_AUDIT_CONTROL_FD=2 \
                --suppress=constParameterPointer:native/loader-audit/observer.c "${flags[@]}"
        fi
        exit ;;
    sanitizers)
        cd -- "$root"
        scratch=$(mktemp -d "${TMPDIR:-/tmp}/wl-sanitizers.XXXXXXXX")
        trap 'rm -rf -- "$scratch"' EXIT
        sanitizer_flags=(-std=c11 -O1 -g '-fsanitize=address,undefined' -fno-sanitize-recover=all
                         -fno-omit-frame-pointer -pthread -I native/recorder)
        [[ -f tests/fixtures/native/libc-build-id.c ]] || { printf 'Sanitizer fixture not present: tests/fixtures/native/libc-build-id.c\n' >&2; exit 2; }
        clang "${sanitizer_flags[@]}" tests/fixtures/native/libc-build-id.c -ldl -o "$scratch/build-id"
        # AddressSanitizer supplies LeakSanitizer on the supported Linux host
        export ASAN_OPTIONS=detect_leaks=1:halt_on_error=1
        export UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1
        export LSAN_OPTIONS=exitcode=1
        "$scratch/build-id" notes
        exit ;;
    cppcheck|cppcheck-raw)
        command -v cppcheck >/dev/null || { echo 'cppcheck is not installed' >&2; exit 2; } ;;
    clippy|clippy-core|clippy-focused)
        command -v cargo >/dev/null || { echo 'cargo is not installed' >&2; exit 2; } ;;
    *) usage; exit 2 ;;
esac
workspace=$("$root/scripts/build.sh" prepare-lints)
printf 'Retained lint inputs and origins: %s\n' "$workspace" >&2

# These fixtures declare one foreign function per declaration start line.
# This is a narrowly scoped fixture reader, NOT a general Rust parser.
# Register only named C imports, never all C functions or a name wildcard.
ffi_model() {
    awk '
        BEGIN { print "<?xml version=\"1.0\"?>"; print "<def format=\"2\">" }
        /^unsafe extern "C" \{$/ { foreign=1; next }
        foreign && /^\}$/ { foreign=0; next }
        foreign && /^[[:space:]]*(safe[[:space:]]+)?fn[[:space:]]+[a-zA-Z_][a-zA-Z0-9_]*\(/ {
            name=$0
            sub(/^[[:space:]]*(safe[[:space:]]+)?fn[[:space:]]+/, "", name)
            sub(/\(.*/, "", name)
            if (!seen[name]++) print "  <entrypoint name=\"" name "\"/>"
        }
        END { if (foreign) exit 2; print "</def>" }
    ' "$1" > "$2"
}

if [[ $mode == cppcheck || $mode == cppcheck-raw ]]; then
    status=0
    cppcheck --version
    printf 'Profile: %s\n' "$mode"
    printf 'sample\texit_status\n' > "$workspace/cppcheck-status.tsv"
    # Each directory is a separate program: never combine unrelated main functions.
    for source in "$workspace"/*/source.c; do
        directory=$(dirname -- "$source")
        name=$(basename -- "$directory")
        mkdir -- "$directory/include"
        flags=(--enable=all --inconclusive --std=c11 --check-level=exhaustive
               --quiet --error-exitcode=1 --suppress=checkersReport -I include)
        if [[ $mode == cppcheck-raw ]]; then
            # Original policy: no entry-point model and no inline suppressions.
            flags+=(--suppress=missingIncludeSystem)
        else
            ffi_model "$directory/source.rs" "$directory/ffi.cfg"
            # POSIX models known library calls. ffi.cfg supplies reachability only:
            # it does NOT assert that an operation is synchronized or race-free.
            flags+=(--library=posix --library=ffi.cfg --inline-suppr)
            # A suppression with no possible include is itself a warning.
            if grep -Eq '^[[:space:]]*#[[:space:]]*include[[:space:]]*<' "$source"; then
                flags+=(--suppress=missingIncludeSystem)
            fi
        fi
        printf '\n=== %s ===\n' "$name"
        printf '%q ' cppcheck . "${flags[@]}" > "$directory/cppcheck-command.txt"
        printf '\n' >> "$directory/cppcheck-command.txt"
        if (cd -- "$directory" && cppcheck . "${flags[@]}") \
            > "$directory/cppcheck.stdout" 2> "$directory/cppcheck.stderr"; then
            result=0
        else
            result=$?
            status=1
        fi
        cat -- "$directory/cppcheck.stdout"
        cat -- "$directory/cppcheck.stderr" >&2
        printf '%s\t%s\n' "$name" "$result" >> "$workspace/cppcheck-status.tsv"
    done
    exit "$status"
fi
cd -- "$workspace"
cargo clippy --version
printf 'Profile: %s\n' "$mode"
flags=(-D warnings -W clippy::pedantic -W clippy::nursery)
case "$mode" in
    clippy)
        # Exact original flags, including the policy Clippy itself rejects.
        flags+=(-W clippy::restriction) ;;
    clippy-core) ;;
    clippy-focused)
        # Opt-in safety/maintainability restrictions, not mutually conflicting styles.
        flags+=(-W unsafe_op_in_unsafe_fn -W clippy::as_conversions
                -W clippy::dbg_macro -W clippy::todo -W clippy::unimplemented
                -W clippy::mem_forget -W clippy::unwrap_used
                -W clippy::undocumented_unsafe_blocks
                -W clippy::multiple_unsafe_ops_per_block) ;;
    *) usage; exit 2 ;;
esac
printf '%q ' cargo clippy --keep-going --all-targets --all-features -- "${flags[@]}" > clippy-command.txt
printf '\n' >> clippy-command.txt
# There are no third-party crates. Keep all diagnostics, including intentional UB.
cargo clippy --keep-going --all-targets --all-features -- "${flags[@]}"
