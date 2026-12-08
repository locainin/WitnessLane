// Data types and validation helpers for preinit launch observation

use std::collections::HashSet;
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::PathBuf;

use super::control::{AUXV_LIMIT, MAPS_LIMIT, invalid, live, read_bounded, stage};
use super::maps;
#[cfg(test)]
use super::paths;

type Error = io::Error;

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ObjectRole {
    Executable,
    Interpreter,
    Auditor,
    Shared,
}

impl ObjectRole {
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::Executable => "executable",
            Self::Interpreter => "interpreter",
            Self::Auditor => "auditor",
            Self::Shared => "shared",
        }
    }
}

#[derive(Clone, Debug)]
pub struct ExpectedObject {
    pub role: ObjectRole,
    pub path: PathBuf,
    pub sha256: String,
    pub device: u64,
    pub inode: u64,
    pub required: bool,
}

#[derive(Debug)]
pub struct Vdso {
    pub sha256: String,
    pub kernel: String,
}

#[derive(Debug)]
pub struct Observation {
    pub run_id: [u8; 16],
    pub pid: u32,
    pub executable_sha256: String,
    pub vdso: Vdso,
    #[cfg(test)]
    pub tasks: Vec<u32>,
    #[cfg(test)]
    pub components: Vec<paths::PathComponent>,
    pub(super) pidfd: OwnedFd,
    pub(super) channel: File,
    pub(super) startup: Vec<u8>,
    pub(super) count: usize,
    pub(super) observed: Vec<ExpectedObject>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub(super) version: u8,
    pub(super) run_id: String,
    pub(super) pid: String,
    pub(super) executable_sha256: String,
    pub(super) vdso: ReceiptVdso,
    pub(super) objects: Vec<ReceiptObject>,
    pub(super) channel_sha256: String,
    pub(super) complete: bool,
}

#[derive(Debug, serde::Serialize)]
pub(super) struct ReceiptVdso {
    pub(super) sha256: String,
    pub(super) kernel: String,
}

#[derive(Debug, serde::Serialize)]
pub(super) struct ReceiptObject {
    pub(super) role: ObjectRole,
    pub(super) sha256: String,
    pub(super) required: bool,
}

pub struct Subject {
    pub(super) pid: u32,
    pub(super) fd: OwnedFd,
}

impl Subject {
    /// Pins a live child process and verifies it leads its own process group.
    ///
    /// # Errors
    ///
    /// Returns an error if cloning `fd` fails, the child is not live, or it lacks a private process group.
    pub fn from_pinned(pid: u32, fd: &OwnedFd) -> Result<Self, Error> {
        let fd = fd.try_clone()?;
        live(&fd).map_err(|error| stage("check child", &error))?;
        let fdinfo = read_bounded(format!("/proc/self/fdinfo/{}", fd.as_raw_fd()), 4_096)
            .map_err(|error| stage("inspect child descriptor", &error))?;
        let fdinfo_text =
            std::str::from_utf8(&fdinfo).map_err(|_| invalid("invalid child fdinfo"))?;
        let pinned_pid = fdinfo_text
            .lines()
            .find_map(|line| line.strip_prefix("Pid:\t"))
            .and_then(|value| value.trim().parse::<u32>().ok())
            .ok_or_else(|| invalid("missing Pid in child descriptor fdinfo"))?;
        if pinned_pid != pid {
            return Err(invalid("target pid does not match pinned pidfd"));
        }
        let raw_pid = i32::try_from(pid).map_err(|_| invalid("invalid target process ID"))?;
        // SAFETY: getpgid only reads the group for the owned child verified against pidfd above
        if unsafe { nix::libc::getpgid(raw_pid) } != raw_pid {
            return Err(invalid("target has no private process group"));
        }
        Ok(Self { pid, fd })
    }
}

/// Computes the supervisor's own vDSO SHA-256 baseline digest.
///
/// # Errors
///
/// Returns an error if the supervisor vDSO auxiliary vector or `/proc/self` mappings cannot be read.
pub fn baseline() -> Result<String, Error> {
    // SAFETY: getauxval only reads this process's immutable auxiliary vector
    let base = unsafe { nix::libc::getauxval(nix::libc::AT_SYSINFO_EHDR) };
    if base == 0 {
        return Err(invalid("missing supervisor vDSO"));
    }
    let pid = std::process::id();
    let auxv = read_bounded("/proc/self/auxv", AUXV_LIMIT)?;
    let mappings = read_bounded("/proc/self/maps", MAPS_LIMIT)?;
    Ok(maps::vdso(pid, &auxv, &mappings, base, None)?.sha256)
}

pub(super) fn expected_valid(expected: &[ExpectedObject], vdso_sha: &str) -> Result<(), Error> {
    let mut names = HashSet::new();
    if !(3..=64).contains(&expected.len())
        || !witnesslane::private::is_sha256_hex(vdso_sha)
        || expected.iter().any(|item| {
            !item.path.is_absolute()
                || !names.insert(&item.path)
                || !witnesslane::private::is_sha256_hex(&item.sha256)
                || item.inode == 0
        })
        || [
            ObjectRole::Executable,
            ObjectRole::Interpreter,
            ObjectRole::Auditor,
        ]
        .iter()
        .any(|role| expected.iter().filter(|item| item.role == *role).count() != 1)
        || expected.iter().any(|item| {
            matches!(item.role, ObjectRole::Executable | ObjectRole::Interpreter) && !item.required
        })
    {
        return Err(invalid("invalid prelaunch allow-list"));
    }
    Ok(())
}
