// Match open loader objects to actual process mappings and file bytes

use std::fs::File;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::Path;

use sha2::{Digest, Sha256};

use super::{Error, ExpectedObject, ObjectRole};

const FILE_LIMIT: u64 = 512 * 1024 * 1024;
const VDSO_LIMIT: u64 = 1024 * 1024;

#[derive(Debug)]
pub(super) struct Mapping {
    start: u64,
    end: u64,
    offset: u64,
    major: u64,
    minor: u64,
    inode: u64,
    permissions: String,
    name: String,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid mapped object")
}

fn mount_device(file: &File, mountinfo: &[u8]) -> Result<(u64, u64), Error> {
    let mut info = std::mem::MaybeUninit::<nix::libc::statx>::zeroed();
    // SAFETY: the empty path selects the open descriptor and the kernel initializes statx
    let result = unsafe {
        nix::libc::statx(
            file.as_raw_fd(),
            c"".as_ptr(),
            nix::libc::AT_EMPTY_PATH,
            nix::libc::STATX_MNT_ID,
            info.as_mut_ptr(),
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful statx initialized the structure
    let info = unsafe { info.assume_init() };
    if info.stx_mask & nix::libc::STATX_MNT_ID == 0 {
        return Err(invalid());
    }
    mountinfo_device(mountinfo, info.stx_mnt_id)
}

/// Looks up the `(major, minor)` device numbers for `mount_id` in raw `/proc/<pid>/mountinfo` bytes.
///
/// # Errors
///
/// Returns an error if `mountinfo` is malformed, not UTF-8, or lacks a unique entry for `mount_id`.
pub fn mountinfo_device(mountinfo: &[u8], mount_id: u64) -> Result<(u64, u64), Error> {
    let mounts = std::str::from_utf8(mountinfo).map_err(|_| invalid())?;
    let mut result = None;
    for line in mounts.lines() {
        let mut fields = line.split_whitespace();
        let id: u64 = fields
            .next()
            .ok_or_else(invalid)?
            .parse()
            .map_err(|_| invalid())?;
        fields.next().ok_or_else(invalid)?;
        let device = fields.next().ok_or_else(invalid)?;
        if id == mount_id {
            let (major, minor) = device.split_once(':').ok_or_else(invalid)?;
            let value = (
                major.parse().map_err(|_| invalid())?,
                minor.parse().map_err(|_| invalid())?,
            );
            if result.replace(value).is_some() {
                return Err(invalid());
            }
        }
    }
    result.ok_or_else(invalid)
}

pub(super) fn parse(bytes: &[u8]) -> Result<Vec<Mapping>, Error> {
    let text = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let mut result = Vec::new();
    for line in text.lines() {
        if result.len() >= 16384 {
            return Err(invalid());
        }
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields.len() < 5 {
            return Err(invalid());
        }
        let (start, end) = fields[0].split_once('-').ok_or_else(invalid)?;
        let (major, minor) = fields[3].split_once(':').ok_or_else(invalid)?;
        let mapping = Mapping {
            start: u64::from_str_radix(start, 16).map_err(|_| invalid())?,
            end: u64::from_str_radix(end, 16).map_err(|_| invalid())?,
            permissions: fields[1].to_owned(),
            offset: u64::from_str_radix(fields[2], 16).map_err(|_| invalid())?,
            major: u64::from_str_radix(major, 16).map_err(|_| invalid())?,
            minor: u64::from_str_radix(minor, 16).map_err(|_| invalid())?,
            inode: fields[4].parse().map_err(|_| invalid())?,
            name: fields[5..].join(" "),
        };
        if mapping.start >= mapping.end
            || mapping.permissions.len() != 4
            || result
                .last()
                .is_some_and(|previous: &Mapping| previous.end > mapping.start)
        {
            return Err(invalid());
        }
        result.push(mapping);
    }
    Ok(result)
}

pub(super) fn digest_file(mut file: &File) -> Result<(String, std::fs::Metadata), Error> {
    let before = file.metadata()?;
    if !before.is_file() || before.len() > FILE_LIMIT {
        return Err(invalid());
    }
    let mut hash = Sha256::new();
    let mut bytes = vec![0_u8; 65_536];
    let mut total = 0_u64;
    loop {
        let count = file.read(&mut bytes)?;
        if count == 0 {
            break;
        }
        total += u64::try_from(count).map_err(|_| invalid())?;
        if total > FILE_LIMIT {
            return Err(invalid());
        }
        hash.update(&bytes[..count]);
    }
    let after = file.metadata()?;
    if total != before.len()
        || before.dev() != after.dev()
        || before.ino() != after.ino()
        || before.len() != after.len()
        || before.mtime() != after.mtime()
        || before.mtime_nsec() != after.mtime_nsec()
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
    {
        return Err(invalid());
    }
    Ok((format!("{:x}", hash.finalize()), after))
}

pub(super) fn file_identity(
    pid: u32,
    path: &Path,
    expected: &ExpectedObject,
    entries: &[Mapping],
    mountinfo: &[u8],
    base: Option<u64>,
) -> Result<String, Error> {
    let file = File::open(path)?;
    let (digest, metadata) = digest_file(&file)?;
    if digest != expected.sha256
        || metadata.dev() != expected.device
        || metadata.ino() != expected.inode
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file identity differs from allow-list",
        ));
    }
    // maps uses the mount's superblock device, which can differ from stat on Btrfs
    let (major, minor) = mount_device(&file, mountinfo)?;
    let candidates: Vec<_> = entries
        .iter()
        .filter(|entry| {
            entry.major == major
                && entry.minor == minor
                && entry.inode == metadata.ino()
                && entry.offset == 0
                && base.is_none_or(|address| {
                    if address == 0 {
                        expected.role == ObjectRole::Executable
                    } else {
                        entry.start == address
                    }
                })
        })
        .collect();
    if candidates.len() != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("ambiguous {:?} mapping at {base:?}", expected.role),
        ));
    }
    let entry = candidates[0];
    // Linux requires CAP_SYS_ADMIN to stat /proc/{pid}/map_files/* directly; readlink only needs
    // PTRACE_MODE_READ_FSCREDS and rules out another Btrfs subvolume with the same inode number
    let mapped = std::fs::read_link(format!(
        "/proc/{pid}/map_files/{:x}-{:x}",
        entry.start, entry.end
    ))?;
    let mapped_metadata = std::fs::metadata(mapped)?;
    if mapped_metadata.dev() != metadata.dev() || mapped_metadata.ino() != metadata.ino() {
        return Err(invalid());
    }
    Ok(digest)
}

pub(super) fn vdso(
    pid: u32,
    auxv: &[u8],
    maps: &[u8],
    audit_base: u64,
    expected: Option<&str>,
) -> Result<super::Vdso, Error> {
    let (pairs, remainder) = auxv.as_chunks::<16>();
    if !remainder.is_empty() {
        return Err(invalid());
    }
    let mut base = None;
    let mut terminated = false;
    for &[
        a0,
        a1,
        a2,
        a3,
        a4,
        a5,
        a6,
        a7,
        b0,
        b1,
        b2,
        b3,
        b4,
        b5,
        b6,
        b7,
    ] in pairs
    {
        let kind = u64::from_le_bytes([a0, a1, a2, a3, a4, a5, a6, a7]);
        let value = u64::from_le_bytes([b0, b1, b2, b3, b4, b5, b6, b7]);
        if terminated {
            return Err(invalid());
        }
        if kind == 0 {
            terminated = true;
        }
        if kind == 33 && (value == 0 || base.replace(value).is_some()) {
            return Err(invalid());
        }
    }
    if !terminated || base != Some(audit_base) {
        return Err(invalid());
    }
    let maps = parse(maps)?;
    let mut virtual_maps = maps.iter().filter(|entry| entry.name == "[vdso]");
    let mapping = virtual_maps.next().ok_or_else(invalid)?;
    let size = mapping.end - mapping.start;
    if virtual_maps.next().is_some()
        || mapping.start != audit_base
        || mapping.start % 4096 != 0
        || mapping.end % 4096 != 0
        || mapping.permissions != "r-xp"
        || mapping.offset != 0
        || mapping.major != 0
        || mapping.minor != 0
        || mapping.inode != 0
        || size > VDSO_LIMIT
    {
        return Err(invalid());
    }
    let mut bytes = vec![0; usize::try_from(size).map_err(|_| invalid())?];
    File::open(format!("/proc/{pid}/mem"))?.read_exact_at(&mut bytes, mapping.start)?;
    super::elf::validate(&bytes).map_err(|()| invalid())?;
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    if expected.is_some_and(|expected| sha256 != expected) {
        return Err(invalid());
    }
    let kernel = std::fs::read_to_string("/proc/sys/kernel/osrelease")?
        .trim()
        .to_owned();
    if kernel.is_empty()
        || kernel.len() > 256
        || !kernel
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-'))
    {
        return Err(invalid());
    }
    Ok(super::Vdso { sha256, kernel })
}
