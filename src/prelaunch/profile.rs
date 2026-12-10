// Embedded prelaunch profile, loader auditor payload, and interpreter verification

use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::elf;
use super::identity::Input;

pub(super) const IMAGE_LIMIT: u64 = 512 * 1024 * 1024;
const PROFILE: &str = witnesslane::private::PROCESS_PROVIDER_EFFECTS_JSON;

#[must_use]
pub const fn auditor_bytes() -> &'static [u8] {
    include_bytes!(concat!(env!("OUT_DIR"), "/wl-loader-audit.so"))
}

#[must_use]
pub fn profile_sha256() -> String {
    static DIGEST: OnceLock<String> = OnceLock::new();
    DIGEST
        .get_or_init(|| format!("{:x}", Sha256::digest(PROFILE.as_bytes())))
        .clone()
}

#[derive(Debug)]
pub struct InterpreterIdentity {
    pub path: PathBuf,
    pub device: u64,
    pub inode: u64,
    pub size: u64,
    pub sha256: String,
    pub build_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FrozenProfile {
    version: u8,
    interpreter: FrozenInterpreter,
    symbols: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FrozenInterpreter {
    path: String,
    object_sha256: String,
    build_id: String,
}

fn frozen_profile() -> &'static FrozenProfile {
    static PARSED: OnceLock<FrozenProfile> = OnceLock::new();
    PARSED.get_or_init(|| {
        serde_json::from_str::<FrozenProfile>(PROFILE)
            .expect("embedded process-provider profile must be valid JSON")
    })
}

pub(super) fn bad() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "loader closure is incomplete or ambiguous",
    )
}

pub(super) fn clean_path(path: &Path) -> bool {
    path.is_absolute()
        && path.to_str().is_some_and(|value| {
            value.len() <= 4096
                && !value.contains(['\0', '$', ':'])
                && !value.bytes().any(|byte| byte.is_ascii_control())
                && value
                    .split('/')
                    .skip(1)
                    .all(|part| !part.is_empty() && part != "." && part != "..")
        })
}

// Compare observations with the reviewed profile, never with another observation
#[must_use]
pub fn trusted_interpreter(identity: &InterpreterIdentity) -> bool {
    let profile = frozen_profile();
    profile.version == 2
        && !profile.symbols.is_empty()
        && identity.device != 0
        && identity.inode != 0
        && identity.size != 0
        && identity.path == Path::new(&profile.interpreter.path)
        && identity.sha256 == profile.interpreter.object_sha256
        && identity.build_id == profile.interpreter.build_id
}

fn root_owned_unwritable_ancestors(path: &Path) -> bool {
    for ancestor in path.ancestors() {
        let Ok(meta) = fs::symlink_metadata(ancestor) else {
            return false;
        };
        if meta.uid() != 0 {
            return false;
        }
        // Symlinks have 0o777 permissions on Linux; check write bits on directories and regular files
        if !meta.file_type().is_symlink() && meta.mode() & 0o022 != 0 {
            return false;
        }
    }
    true
}

// Accept either the pinned profile interpreter or the root-owned system x86-64 ABI dynamic linker
// so local supervised LD_AUDIT launch observation works across host glibc upgrades without trusting
// user-writable or non-standard interpreter paths.
#[must_use]
pub fn trusted_launch_interpreter(identity: &InterpreterIdentity) -> bool {
    if trusted_interpreter(identity) {
        return true;
    }
    let profile = frozen_profile();
    if identity.device == 0
        || identity.inode == 0
        || identity.size == 0
        || identity.build_id.is_empty()
        || identity.path != Path::new(&profile.interpreter.path)
    {
        return false;
    }
    if !root_owned_unwritable_ancestors(&identity.path) {
        return false;
    }
    let Ok(canonical) = fs::canonicalize(&identity.path) else {
        return false;
    };
    if !clean_path(&canonical) || !root_owned_unwritable_ancestors(&canonical) {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(&canonical) else {
        return false;
    };
    meta.is_file()
        && meta.uid() == 0
        && meta.mode() & 0o6022 == 0
        && meta.dev() == identity.device
        && meta.ino() == identity.inode
        && meta.len() == identity.size
}

/// Reads and hashes the ELF `PT_INTERP` dynamic loader named by `executable`.
///
/// # Errors
///
/// Returns an error if `executable` or its interpreter path is unsafe, unreadable, or not a valid ELF.
// Freeze loader identity without treating executable-selected bytes as trusted
pub fn interpreter_identity(executable: &Path) -> io::Result<Option<InterpreterIdentity>> {
    if !clean_path(executable) {
        return Err(bad());
    }
    let (main, bytes) = Input::read_no_follow(executable, IMAGE_LIMIT, true)?;
    let image = elf::read(&bytes)?;
    let Some(path) = image.interpreter else {
        main.verify_no_follow()?;
        return Ok(None);
    };
    let path = PathBuf::from(path);
    if !clean_path(&path) {
        return Err(bad());
    }
    let (loader, bytes) = Input::read_no_follow(&path, IMAGE_LIMIT, false)?;
    let image = elf::read(&bytes)?;
    if image.kind != 3 {
        return Err(bad());
    }
    let build_id = image.build_id.ok_or_else(bad)?;
    main.verify_no_follow()?;
    loader.verify_no_follow()?;
    Ok(Some(InterpreterIdentity {
        path,
        device: loader.device,
        inode: loader.inode,
        size: loader.size(),
        sha256: loader.sha256,
        build_id,
    }))
}
