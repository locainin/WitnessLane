"""Adapt blocking mutex operations in temporary source copies."""

import re
from pathlib import Path

TRY_LOCK = re.compile(r"\b(?:pthread_mutex_trylock|try_lock)\s*\(")
C_START = """
#include <deloxide.h>
#include <stdio.h>
static void on_cycle(const char *info) {
    if (!info || !*info) abort();
    fputs("DELOXIDE_CYCLE\\n", stderr);
    fflush(stderr);
    _Exit(86);
}
"""
RUST_START = """
    deloxide::Deloxide::new().callback(|cycle| {
        assert!(!cycle.thread_cycle.is_empty());
        eprintln!("DELOXIDE_CYCLE");
        std::process::exit(86);
    }).start().expect("start Deloxide");
"""


def adapt_c(source: str) -> str:
    # Initialize every tracked lock before the first pthread is spawned
    declaration = r"static pthread_mutex_t (\w+) = PTHREAD_MUTEX_INITIALIZER;"
    locks = re.findall(declaration, source)
    requests = source.count("pthread_mutex_lock(")
    if not locks or not requests or TRY_LOCK.search(source):
        raise ValueError("Unexpected pthread lock set")
    source = re.sub(declaration, r"static void *\1;", source)
    setup = "    if (deloxide_init(NULL, on_cycle) != 0) abort();\n"
    for name in locks:
        setup += f"    {name} = deloxide_create_mutex();\n    if (!{name}) abort();\n"
        for operation in ("lock", "unlock"):
            source = source.replace(
                f"pthread_mutex_{operation}(&{name})", f"deloxide_{operation}_mutex({name})"
            )
        source = source.replace(
            f"require_success(pthread_mutex_destroy(&{name}));", f"deloxide_destroy_mutex({name});"
        )
    source, count = re.subn(
        r"^int [A-Za-z_]\w*\(void\) \{",
        lambda m: m[0] + "\n" + setup,
        source,
        flags=re.M,
    )
    if count != 1 or "pthread_mutex_" in source or source.count("deloxide_lock_mutex(") != requests:
        raise ValueError("Incomplete pthread adaptation")
    # The declarations must precede the worker definitions
    source = source.replace("#include <stdlib.h>", "#include <stdlib.h>\n" + C_START, 1)
    return source


def adapt_rust(source: str) -> str:
    # Keep scope, barrier and guard lifetimes intact when swapping mutex types
    source = source.replace("use std::sync::{Barrier, Mutex};", "use std::sync::{Barrier, LazyLock};")
    source, locks = re.subn(
        r"static (\w+): Mutex<\(\)> = Mutex::new\(\(\)\);",
        r"static \1: LazyLock<deloxide::Mutex<()>> = LazyLock::new(|| deloxide::Mutex::new(()));",
        source,
    )
    requests = source.count(".lock(")
    source, calls = re.subn(r'\.lock\(\)\.expect\("\w+ lock poisoned"\)', ".lock()", source)
    if not locks or not calls or calls != requests or source.count("thread::scope(") != 1:
        raise ValueError("Incomplete Rust mutex adaptation")
    return source.replace("thread::scope(", RUST_START + "    thread::scope(")


def supported(source: str) -> bool:
    # Check the same substitutions before scheduling either side of a comparison
    standard = "Mutex::new(" in source
    if standard == ("pthread_mutex_" in source) or TRY_LOCK.search(source):
        return False
    try:
        (adapt_rust if standard else adapt_c)(source)
    except ValueError:
        return False
    return True


def adapt(directory: Path) -> bool:
    # The extraction step has already separated both languages, regardless of entry point
    c = directory / "source.c"
    rust = directory / "source.rs"
    c_source, rust_source = c.read_text(), rust.read_text()
    pthread = "pthread_mutex_" in c_source
    standard = "Mutex::new(" in rust_source
    if pthread == standard or TRY_LOCK.search(c_source) or TRY_LOCK.search(rust_source):
        raise ValueError("Expected a single blocking mutex API")
    if standard:
        rust.write_text(adapt_rust(rust_source))
    else:
        c.write_text(adapt_c(c_source))
    return standard
