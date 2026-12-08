// Verifies cached Rust observer libraries against a trusted build receipt
// Binds each archive and its allocator inventory to the exact build inputs

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::path::{Component, Path, PathBuf};

use nix::fcntl::{OFlag, open, openat};
use nix::sys::stat::Mode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{COMMIT, STDLIB_CRATES, TARGET};

#[path = "observer_sysroot_archive.rs"]
pub mod archive;

const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
const FAMILY_TOTALS: [u64; 4] = [127, 1, 333, 7];
pub const FROZEN_PROFILE_FLAGS: &str = "build-std=std,panic_unwind\ntarget=x86_64-unknown-linux-gnu\nprofile=release\nopt-level=1\ncodegen-units=1\ndebug=1\nincremental=false\n";
const REQUIRED_HASHES: &[&str] = &[
    "rustc",
    "rust_llvm",
    "cargo",
    "rust_sources",
    "std_lock",
    "target_sysroot",
    "opt",
    "clang",
    "llvm_ar",
    "pass_source",
    "pass_binary",
    "recipe",
    "flags",
];

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct BuildInputs {
    pub target: String,
    pub rustc_commit: String,
    pub tool_hashes: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModuleReceipt {
    pub archive: String,
    pub member: String,
    pub original_ir_sha256: String,
    pub observed_ir_sha256: String,
    pub original_object_sha256: String,
    pub observed_object_sha256: String,
    pub original_archive_sha256: String,
    pub observed_archive_sha256: String,
    pub inventoried: [u64; 4],
    pub instrumented: [u64; 4],
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProcessEffectIdentity {
    pub profile_sha256: String,
    pub summary_sha256: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SysrootReceipt {
    pub inputs: BuildInputs,
    pub modules: BTreeMap<String, ModuleReceipt>,
    pub process_effects: Option<ProcessEffectIdentity>,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn digest_is_valid(value: &str) -> bool {
    witnesslane::private::is_sha256_hex(value)
}

fn hash_is_valid(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn validate_inputs(inputs: &BuildInputs) -> io::Result<()> {
    if inputs.target != TARGET
        || inputs.rustc_commit != COMMIT
        || inputs.tool_hashes.len() != REQUIRED_HASHES.len()
    {
        return Err(invalid(
            "observer sysroot profile differs from the pinned profile",
        ));
    }
    if REQUIRED_HASHES.iter().any(|name| {
        !inputs
            .tool_hashes
            .get(*name)
            .is_some_and(|value| digest_is_valid(value))
    }) {
        return Err(invalid("observer sysroot build inputs are incomplete"));
    }
    let flags = format!("{:x}", Sha256::digest(FROZEN_PROFILE_FLAGS.as_bytes()));
    if inputs.tool_hashes.get("flags") != Some(&flags) {
        return Err(invalid(
            "observer sysroot build flags differ from the frozen profile",
        ));
    }
    Ok(())
}

pub fn cache_key(inputs: &BuildInputs) -> io::Result<String> {
    validate_inputs(inputs)?;
    // Include a format tag so a later receipt format cannot reuse this cache key
    let mut hash = Sha256::new();
    hash.update(b"witnesslane-observer-sysroot-v1\0");
    hash.update(serde_json::to_vec(inputs).map_err(io::Error::other)?);
    Ok(format!("{:x}", hash.finalize()))
}

fn valid_names(name: &str, receipt: &ModuleReceipt) -> bool {
    let Some(identity) = receipt
        .archive
        .strip_prefix("lib")
        .and_then(|value| value.strip_suffix(".rlib"))
    else {
        return false;
    };
    let Some((archive_crate, archive_hash)) = identity.rsplit_once('-') else {
        return false;
    };
    if archive_crate != name || !hash_is_valid(archive_hash) {
        return false;
    }
    let prefix = format!("{identity}.{name}.");
    receipt
        .member
        .strip_prefix(&prefix)
        .and_then(|value| value.strip_suffix("-cgu.0.rcgu.o"))
        .is_some_and(hash_is_valid)
}

fn validate_module(name: &str, module: &ModuleReceipt) -> io::Result<()> {
    if !valid_names(name, module) || module.inventoried != module.instrumented {
        return Err(invalid("observer sysroot module inventory is incomplete"));
    }
    if [
        &module.original_ir_sha256,
        &module.observed_ir_sha256,
        &module.original_object_sha256,
        &module.observed_object_sha256,
        &module.original_archive_sha256,
        &module.observed_archive_sha256,
    ]
    .iter()
    .any(|value| !digest_is_valid(value))
    {
        return Err(invalid("observer sysroot module has an invalid digest"));
    }
    if module.inventoried.iter().any(|count| *count != 0)
        && (module.original_ir_sha256 == module.observed_ir_sha256
            || module.original_object_sha256 == module.observed_object_sha256
            || module.original_archive_sha256 == module.observed_archive_sha256)
    {
        return Err(invalid("instrumented module did not change"));
    }
    Ok(())
}

pub fn open_cache_directory(path: &Path) -> io::Result<File> {
    let flags = OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
    let mut directory = open(
        if path.is_absolute() { "/" } else { "." },
        flags,
        Mode::empty(),
    )?;
    // Open each component from the preceding directory so no parent symlink is followed
    for component in path.components() {
        match component {
            Component::Normal(name) => directory = openat(&directory, name, flags, Mode::empty())?,
            Component::RootDir | Component::CurDir => {}
            Component::ParentDir | Component::Prefix(_) => {
                return Err(invalid("invalid observer sysroot path"));
            }
        }
    }
    Ok(File::from(directory))
}

fn archive_digest(
    directory: &File,
    module: &ModuleReceipt,
    remaining: &mut u64,
) -> io::Result<(String, String)> {
    let flags = OFlag::O_RDONLY | OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK | OFlag::O_CLOEXEC;
    let file = File::from(openat(
        directory,
        module.archive.as_str(),
        flags,
        Mode::empty(),
    )?);
    archive::digest_archive(file, &module.member, remaining)
}

// The caller must bind this receipt to the trusted build and recheck consumed bytes
pub fn verify_cached_sysroot(
    directory: &File,
    inputs: &BuildInputs,
    receipt: &SysrootReceipt,
) -> io::Result<()> {
    validate_inputs(inputs)?;
    if &receipt.inputs != inputs {
        return Err(invalid("observer sysroot build identity changed"));
    }
    if receipt.process_effects.as_ref().is_some_and(|identity| {
        !digest_is_valid(&identity.profile_sha256) || !digest_is_valid(&identity.summary_sha256)
    }) {
        return Err(invalid(
            "observer sysroot process effect identity is invalid",
        ));
    }
    let actual: BTreeSet<_> = receipt.modules.keys().map(String::as_str).collect();
    let expected: BTreeSet<_> = STDLIB_CRATES.iter().copied().collect();
    if actual != expected {
        return Err(invalid("observer sysroot crate closure is incomplete"));
    }
    let mut archives = BTreeSet::new();
    let mut totals = [0_u64; 4];
    for (name, module) in &receipt.modules {
        validate_module(name, module)?;
        if !archives.insert(module.archive.as_str()) {
            return Err(invalid("observer sysroot archives are ambiguous"));
        }
        for (total, count) in totals.iter_mut().zip(module.inventoried) {
            *total = total
                .checked_add(count)
                .ok_or_else(|| invalid("observer sysroot inventory overflows"))?;
        }
    }
    if totals != FAMILY_TOTALS {
        return Err(invalid(
            "observer sysroot allocation inventory differs from the pinned profile",
        ));
    }
    let anchored = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
    let mut entries = 0_usize;
    for entry in fs::read_dir(anchored)? {
        let entry = entry?;
        entries += 1;
        if entries > archives.len() {
            return Err(invalid("observer sysroot has missing or unexpected files"));
        }
        let name = entry.file_name();
        if !name.to_str().is_some_and(|name| archives.contains(name)) {
            return Err(invalid("observer sysroot has an unexpected file"));
        }
    }
    if entries != archives.len() {
        return Err(invalid("observer sysroot has missing or unexpected files"));
    }
    let mut remaining = MAX_ARCHIVE_BYTES;
    for module in receipt.modules.values() {
        let (archive, object) = archive_digest(directory, module, &mut remaining)?;
        if archive != module.observed_archive_sha256 || object != module.observed_object_sha256 {
            return Err(invalid("observer sysroot archive changed"));
        }
    }
    Ok(())
}
