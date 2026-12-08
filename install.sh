#!/usr/bin/env bash
# Interactive installer, updater, and uninstaller for WitnessLane (`wl`).

set -euo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
if [[ -n "${WL_PREFIX:-}" ]]; then
    PREFIX="$WL_PREFIX"
    case "$PREFIX" in
        /*) ;;
        *) PREFIX="${PWD}/${PREFIX}" ;;
    esac
else
    [[ -n "${HOME:-}" ]] || { printf '[witnesslane] error: HOME is not set; set WL_PREFIX explicitly.\n' >&2; exit 1; }
    PREFIX="${HOME}/.local"
fi

log() { local IFS=' '; printf '[witnesslane] %s\n' "$*"; }
warn() { local IFS=' '; printf '[witnesslane] warning: %s\n' "$*" >&2; }
die() { local IFS=' '; printf '[witnesslane] error: %s\n' "$*" >&2; exit 1; }

usage() {
    printf '%s\n' \
        'Usage: ./install.sh [install|update|uninstall|doctor]' \
        '' \
        '  (no args)  Open the interactive menu (or install if non-interactive)' \
        '  install    Install or rebuild wl and viewer assets' \
        '  update     Pull latest commits from origin and reinstall' \
        '  uninstall  Remove installed wl binaries, cache, and local state' \
        '  doctor     Check local compiler and runtime toolchain health' \
        '' \
        'Environment:' \
        '  WL_PREFIX  Install prefix (default: ~/.local)'
}

require_tools() {
    local kernel arch tool missing_list
    local -a missing=()
    kernel="$(uname -s)"
    arch="$(uname -m)"
    [[ "$kernel" == "Linux" && "$arch" == "x86_64" ]] \
        || die "WitnessLane requires Linux x86_64 (found ${kernel} ${arch})."

    for tool in cargo rustc clang clang++ bun; do
        if ! command -v -- "$tool" >/dev/null 2>&1; then
            missing+=("$tool")
        fi
    done
    if [[ ${#missing[@]} -gt 0 ]]; then
        missing_list="$(IFS=' '; printf '%s' "${missing[*]}")"
        die "missing required tool(s): ${missing_list}"
    fi

    for tool in llvm-config opt ld.lld; do
        if ! command -v -- "$tool" >/dev/null 2>&1; then
            warn "optional native-capture tool not found on PATH: ${tool}"
        fi
    done
}

do_install() {
    require_tools
    cd -- "$SCRIPT_DIR"
    [[ -f Cargo.toml && -f package.json ]] \
        || die "run ./install.sh from the WitnessLane repository root."

    log "Installing JS/TS dependencies..."
    bun install --frozen-lockfile

    log "Building viewer assets..."
    bun run build

    log "Building and installing wl into ${PREFIX}/bin..."
    mkdir -p -- "$PREFIX"
    cargo install --force --locked --path "$SCRIPT_DIR" --root "$PREFIX"

    local version
    version="$("${PREFIX}/bin/wl" --version)"
    log "Installed ${version} -> ${PREFIX}/bin/wl"
    case ":${PATH:-}:" in
        *":${PREFIX}/bin:"*) ;;
        *) printf 'Add to PATH: export PATH="%s:$%s"\n' "${PREFIX}/bin" "PATH" ;;
    esac
    log "Quickstart: wl <file.c|file.rs>  (or wl --help)"
}

do_update() {
    command -v -- git >/dev/null 2>&1 || die "missing required tool: git"
    cd -- "$SCRIPT_DIR"
    git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git checkout; update requires a git clone."
    git remote get-url origin >/dev/null 2>&1 || die "no 'origin' git remote configured."

    local branch upstream remote behind status
    branch="$(git symbolic-ref --quiet --short HEAD || true)"
    [[ -n "$branch" ]] || die "detached HEAD; checkout a branch first."

    upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || printf 'origin/%s' "$branch")"
    remote="${upstream%%/*}"

    log "Checking for updates..."
    git fetch --quiet -- "$remote"
    git rev-parse --verify --quiet "$upstream" >/dev/null 2>&1 || die "remote branch '${upstream}' not found."

    behind="$(git rev-list --count "HEAD..${upstream}")"
    if [[ "$behind" -eq 0 ]]; then
        log "Already up to date with ${upstream}."
        return
    fi

    status="$(git status --porcelain)"
    [[ -z "$status" ]] || die "uncommitted changes present; commit or stash them before updating."
    log "Updating (${behind} new commit(s))..."
    git pull --ff-only -- "$remote" "${upstream#"$remote"/}"
    do_install
}

do_uninstall() {
    [[ -n "$PREFIX" && "$PREFIX" != "/" ]] || die "refusing to uninstall from invalid prefix '${PREFIX}'"
    local cache_base="" state_base="" cache_dir state_dir
    if [[ -n "${XDG_CACHE_HOME:-}" ]]; then
        cache_base="$XDG_CACHE_HOME"
    elif [[ -n "${HOME:-}" ]]; then
        cache_base="${HOME}/.cache"
    fi
    if [[ -n "${XDG_STATE_HOME:-}" ]]; then
        state_base="$XDG_STATE_HOME"
    elif [[ -n "${HOME:-}" ]]; then
        state_base="${HOME}/.local/state"
    fi
    rm -f -- "${PREFIX}/bin/wl" "${PREFIX}/bin/wl-linker-audit"
    if [[ "$cache_base" == /* ]]; then
        cache_dir="${cache_base}/witnesslane"
        rm -rf -- "$cache_dir"
    fi
    if [[ "$state_base" == /* ]]; then
        state_dir="${state_base}/witnesslane"
        rm -rf -- "$state_dir"
    fi
    log "Uninstalled WitnessLane binaries, cache, and local state."
}

do_doctor() {
    command -v -- bun >/dev/null 2>&1 || die "missing required tool: bun"
    cd -- "$SCRIPT_DIR"
    bun scripts/doctor.ts
}

menu() {
    local choice
    while true; do
        printf '\nWitnessLane\n'
        printf '  1) Install\n'
        printf '  2) Update\n'
        printf '  3) Uninstall\n'
        printf '  4) Check toolchain (doctor)\n'
        printf '  5) Exit\n\n'
        printf 'Select [1-5]: '
        IFS= read -r choice || { printf '\n'; return; }
        case "$choice" in
            1) do_install; return ;;
            2) do_update; return ;;
            3) do_uninstall; return ;;
            4) do_doctor; return ;;
            5|q|Q) return ;;
            *) printf 'Please choose 1, 2, 3, 4, or 5.\n' ;;
        esac
    done
}

case "${1:-}" in
    "")
        if [[ -t 0 ]]; then menu; else do_install; fi
        ;;
    install)   do_install ;;
    update)    do_update ;;
    uninstall) do_uninstall ;;
    doctor)    do_doctor ;;
    -h|--help) usage ;;
    *)         die "unknown command '$1' (expected: install, update, uninstall, doctor)" ;;
esac
