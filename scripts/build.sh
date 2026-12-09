#!/usr/bin/env bash
# One authored file; two compilers; one executable. No application logic here.
set -euo pipefail
umask 077
root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
work=''
keep=0
cleanup() {
    if [[ $keep == 0 && -n $work && -d $work ]]; then rm -rf -- "$work"; fi
}
trap cleanup EXIT
fail() { printf '%s\n' "$*" >&2; exit 2; }
need() { command -v -- "$1" >/dev/null || fail "Required command not found: $1"; }
usage() {
    printf '%s\n' \
        'Usage: ./scripts/build.sh {build|run|extract} tests/fixtures/samples/{CinRust|RustInC}/case/case.{c|rs}' \
        '       ./scripts/build.sh prepare-lints' \
        'build: prints a retained executable path; run: runs with a 3-second deadline.' \
        'extract: prints a retained directory containing both compiler inputs.' \
        'prepare-lints: prints an isolated Cargo workspace containing every Rust and C part.'
}
# Replace excluded lines with blanks so generated source retains original line numbers.
extract() {
    local source=$1 destination=$2 begin=$3 end=$4
    awk -v begin="$begin" -v end="$end" '
        $0 == begin {
            if (opened || closed) { bad=1; exit 2 }
            opened=1; active=1; print ""; next
        }
        $0 == end {
            if (!active || closed) { bad=1; exit 2 }
            active=0; closed=1; print ""; next
        }
        { if (active) print; else print "" }
        END { if (bad || !opened || !closed || active) exit 2 }
    ' "$source" > "$destination" || fail "Invalid embedded-source markers: $source"
}
inputs() {
    local source=$1 destination=$2 target begin end
    case "$source" in
        *.c)
            cp -- "$source" "$destination/source.c"
            target="$destination/source.rs"
            begin='/* RUST'
            end='END RUST */'
            ;;
        *.rs)
            cp -- "$source" "$destination/source.rs"
            target="$destination/source.c"
            begin='/* C'
            end='END C */'
            ;;
        *) fail 'Expected a .c or .rs source file' ;;
    esac
    # Preserve explicit marker validation and use the parser for unlabeled blocks
    if awk '$0 == "/* RUST" || $0 == "/* C" || $0 == "END RUST */" || $0 == "END C */" { found=1 } END { exit !found }' "$source"; then
        extract "$source" "$target" "$begin" "$end"
    else
        need bun
        bun "$root/scripts/extract-mixed.ts" "$source" "$target"
    fi
}
[[ $# -ge 1 ]] || { usage; exit 2; }
mode=$1
shift
case "$mode" in build|run|extract|prepare-lints) ;; *) usage; exit 2 ;; esac
need awk
need mktemp
if [[ $mode == prepare-lints ]]; then
    [[ $# == 0 ]] || fail 'prepare-lints takes no arguments'
    work=$(mktemp -d "${TMPDIR:-/tmp}/migration-lints.XXXXXXXX")
    mkdir -- "$work/include"
    printf '[workspace]\nresolver = "2"\nmembers = [\n' > "$work/Cargo.toml"
    shopt -s nullglob
    sources=("$root"/tests/fixtures/samples/{CinRust,RustInC}/*/*.{c,rs})
    [[ ${#sources[@]} -gt 0 ]] || fail 'No samples found'
    for source in "${sources[@]}"; do
        case_name=$(basename -- "$(dirname -- "$source")")
        host=$(basename -- "$(dirname -- "$(dirname -- "$source")")")
        # Cargo package names use the same slug for mixed and standalone specimens
        case_name=${case_name,,}
        case_name=${case_name//-/_}
        stem=$(basename -- "$source")
        stem=${stem%.*}
        [[ $case_name =~ ^[a-z_][a-z0-9_]*$ && $stem =~ ^[a-z_][a-z0-9_]*$ ]] || fail 'Unexpected sample name'
        if [[ $stem == "$case_name" ]]; then
            name="${host,,}_$case_name"
        else
            name="variant_${host,,}_${#case_name}_${case_name}_${stem}"
        fi
        mkdir -- "$work/$name"
        inputs "$source" "$work/$name"
        printf '    "%s",\n' "$name" >> "$work/Cargo.toml"
        {
            printf '[package]\nname = "%s"\nversion = "0.1.0"\n' "$name"
            printf 'edition = "2024"\nrust-version = "1.85"\npublish = false\n'
            if [[ $source == *.c ]]; then
                printf '\n[lib]\npath = "source.rs"\ncrate-type = ["staticlib"]\n'
            else
                printf '\n[[bin]]\nname = "%s"\npath = "source.rs"\n' "$name"
            fi
        } > "$work/$name/Cargo.toml"
        printf '%s\n' "$source" > "$work/$name/ORIGIN.txt"
    done
    printf ']\n' >> "$work/Cargo.toml"
    keep=1
    printf '%s\n' "$work"
    exit 0
fi
[[ $# == 1 ]] || { usage; exit 2; }
need realpath
source=$(realpath -e -- "$1") || fail "Source not found: $1"
[[ -f $source ]] || fail 'Source must be a regular file'
case "$source" in *.c) host=c ;; *.rs) host=rs ;; *) fail 'Expected .c or .rs' ;; esac
if [[ $mode != extract ]]; then
    cc=${CC:-cc}
    rustc=${RUSTC:-rustc}
    need "$cc"
    need "$rustc"
    kernel=$(uname -s)
    [[ $kernel == Linux ]] || fail 'This build recipe targets native Linux'
    optimization=${OPT_LEVEL:-0}
    [[ $optimization =~ ^[0-3]$ ]] || fail 'OPT_LEVEL must be 0, 1, 2, or 3'
    if [[ $mode == run ]]; then need timeout; fi
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/migration-build.XXXXXXXX")
inputs "$source" "$work"
printf '%s\n' "$source" > "$work/ORIGIN.txt"
if [[ $mode == extract ]]; then
    keep=1
    printf '%s\n' "$work"
    exit 0
fi
# Native and extracted inputs are snapshots of the same authored file.
# Both map back to that original path for source-level debugging.
cflags=(-std=c11 -Wall -Wextra -Werror -Wpedantic -g "-O$optimization" -pthread
        "-fdebug-prefix-map=$work/source.c=$source")
rflags=(--edition=2024 --crate-name migration_fixture -D warnings -g
        -C "opt-level=$optimization" -C force-frame-pointers=yes
        --remap-path-prefix "$work/source.rs=$source")
if [[ $host == c ]]; then
    "$rustc" "${rflags[@]}" --crate-type staticlib "$work/source.rs" -o "$work/foreign.a"
    "$cc" "${cflags[@]}" "$work/source.c" "$work/foreign.a" \
        -lgcc_s -lutil -lrt -lm -ldl -o "$work/sample"
else
    "$cc" "${cflags[@]}" -c "$work/source.c" -o "$work/foreign.o"
    "$rustc" "${rflags[@]}" "$work/source.rs" \
        -C "link-arg=$work/foreign.o" -C link-arg=-pthread -o "$work/sample"
fi
if [[ $mode == build ]]; then
    keep=1
    printf '%s\n' "$work/sample"
else
    # The timeout starts after compilation. Prevent core files from intentional faults.
    ulimit -c 0
    set +e
    timeout --kill-after=1s 3s "$work/sample"
    status=$?
    set -e
    if [[ $status == 124 || $status == 137 ]]; then
        printf 'Status %s may indicate a deadline, a child exit, or termination by a signal; it does not establish deadlock.\n' "$status" >&2
    fi
    exit "$status"
fi
