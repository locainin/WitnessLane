// Defines the native and compiler sources embedded in the local CLI
// Produces stable dependency digests for capture receipts
// Assembles the observer pass with its checked local headers

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::OnceLock;

use sha2::{Digest, Sha256};

pub(super) const COMPILER_PASS_BYTES: usize = 512 * 1024;

// Embed the same producer sources that qualification checks
include!(concat!(env!("OUT_DIR"), "/embedded-assets.rs"));

pub(super) fn stage(directory: &Path) -> io::Result<()> {
    for (name, text) in ASSETS {
        let path = directory.join(name);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, text)?;
    }
    Ok(())
}

#[must_use]
pub fn asset_digests() -> BTreeMap<&'static str, String> {
    static DIGESTS: OnceLock<BTreeMap<&'static str, String>> = OnceLock::new();
    DIGESTS
        .get_or_init(|| {
            ASSETS
                .iter()
                .map(|(name, text)| (*name, format!("{:x}", Sha256::digest(text.as_bytes()))))
                .collect()
        })
        .clone()
}

// Keep each embedded header beside its relative include path
const OBSERVER_HEADERS: &[(&str, &str)] = &[
    (
        "threads/rust-mutex.h",
        include_str!("../../tools/capture/llvm-observer/threads/rust-mutex.h"),
    ),
    (
        "heap/model.h",
        include_str!("../../tools/capture/llvm-observer/heap/model.h"),
    ),
    (
        "threads/sync.h",
        include_str!("../../tools/capture/llvm-observer/threads/sync.h"),
    ),
    (
        "process/provider.h",
        include_str!("../../tools/capture/llvm-observer/process/provider.h"),
    ),
    (
        "process/targets.h",
        include_str!("../../tools/capture/llvm-observer/process/targets.h"),
    ),
    (
        "threads/profile.h",
        include_str!("../../tools/capture/llvm-observer/threads/profile.h"),
    ),
    (
        "heap/pointer-proof.h",
        include_str!("../../tools/capture/llvm-observer/heap/pointer-proof.h"),
    ),
    (
        "threads/handoffs.h",
        include_str!("../../tools/capture/llvm-observer/threads/handoffs.h"),
    ),
    (
        "threads/mixed-custody.h",
        include_str!("../../tools/capture/llvm-observer/threads/mixed-custody.h"),
    ),
    (
        "process/recorder.h",
        include_str!("../../tools/capture/llvm-observer/process/recorder.h"),
    ),
    (
        "heap/transfers.h",
        include_str!("../../tools/capture/llvm-observer/heap/transfers.h"),
    ),
    (
        "heap/analysis.h",
        include_str!("../../tools/capture/llvm-observer/heap/analysis.h"),
    ),
    (
        "process/mixed.h",
        include_str!("../../tools/capture/llvm-observer/process/mixed.h"),
    ),
    (
        "pass/context.h",
        include_str!("../../tools/capture/llvm-observer/pass/context.h"),
    ),
    (
        "pass/process-boundaries.h",
        include_str!("../../tools/capture/llvm-observer/pass/process-boundaries.h"),
    ),
    (
        "pass/heap-instrument.h",
        include_str!("../../tools/capture/llvm-observer/pass/heap-instrument.h"),
    ),
    (
        "pass/instruction-instrument.h",
        include_str!("../../tools/capture/llvm-observer/pass/instruction-instrument.h"),
    ),
];

const COMPILER_BRIDGE_BYTES: usize = 192 * 1024;

const BRIDGE_HEADERS: &[(&str, &str)] = &[
    (
        "bridge/shadow.h",
        include_str!("../../tools/capture/llvm-observer/bridge/shadow.h"),
    ),
    (
        "bridge/quarantine.h",
        include_str!("../../tools/capture/llvm-observer/bridge/quarantine.h"),
    ),
    (
        "bridge/heap-hooks.h",
        include_str!("../../tools/capture/llvm-observer/bridge/heap-hooks.h"),
    ),
    (
        "bridge/wrap-alloc.h",
        include_str!("../../tools/capture/llvm-observer/bridge/wrap-alloc.h"),
    ),
    (
        "bridge/memory-events.h",
        include_str!("../../tools/capture/llvm-observer/bridge/memory-events.h"),
    ),
];

pub(super) fn observer_header_names() -> impl Iterator<Item = &'static str> {
    OBSERVER_HEADERS.iter().map(|&(name, _)| name)
}

fn expand_headers(
    root: &str,
    headers: &[(&str, &str)],
    max_bytes: usize,
    label: &str,
) -> Result<String, String> {
    let mut source = root.to_owned();
    for &(name, header) in headers {
        let marker = format!("#include \"{name}\"");
        let Some((before, after)) = source.split_once(&marker) else {
            return Err(format!("{label} header is missing"));
        };
        if after.contains(&marker) {
            return Err(format!("{label} header is ambiguous"));
        }
        source = format!("{before}{header}{after}");
    }
    if source.len() > max_bytes {
        return Err(format!("{label} source exceeds its limit"));
    }
    Ok(source)
}

/// Assemble the compiler observer source with its embedded headers
///
/// # Errors
/// Returns an error if an include marker is missing or ambiguous, or the source is too large
pub fn compiler_pass_snapshot() -> io::Result<String> {
    static SNAPSHOT: OnceLock<Result<String, String>> = OnceLock::new();
    let cached = SNAPSHOT.get_or_init(|| {
        expand_headers(
            include_str!("../../tools/capture/llvm-observer/pass.cpp"),
            OBSERVER_HEADERS,
            COMPILER_PASS_BYTES,
            "Compiler observer",
        )
    });
    cached.clone().map_err(io::Error::other)
}

/// Assemble the native observer bridge source with its embedded headers
///
/// # Errors
/// Returns an error if an include marker is missing or ambiguous, or the source is too large
pub fn compiler_bridge_snapshot() -> io::Result<String> {
    static SNAPSHOT: OnceLock<Result<String, String>> = OnceLock::new();
    let cached = SNAPSHOT.get_or_init(|| {
        expand_headers(
            include_str!("../../tools/capture/llvm-observer/native-bridge.c"),
            BRIDGE_HEADERS,
            COMPILER_BRIDGE_BYTES,
            "Observer bridge",
        )
    });
    cached.clone().map_err(io::Error::other)
}
