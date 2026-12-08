// Provides private paths and bounded file access for the CLI
// Checks file types before reading retained detector output
// Keeps cached data and capture files within the chosen directories

use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::path::PathBuf;

#[doc(hidden)]
pub const PROCESS_PROVIDER_EFFECTS_JSON: &str =
    include_str!("../tools/capture/llvm-observer/process-provider-effects.json");
#[doc(hidden)]
pub const AUDIT_CONTROL_FD: i32 = 197;
#[doc(hidden)]
pub const LOADER_AUDIT_FD: i32 = 198;

#[doc(hidden)]
#[must_use]
pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[doc(hidden)]
#[must_use]
pub fn read_le_bytes<const N: usize>(bytes: &[u8], offset: usize) -> Option<[u8; N]> {
    bytes.get(offset..offset.checked_add(N)?)?.try_into().ok()
}

#[doc(hidden)]
#[must_use]
pub fn read_le_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    read_le_bytes::<2>(bytes, offset).map(u16::from_le_bytes)
}

#[doc(hidden)]
#[must_use]
pub fn read_le_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    read_le_bytes::<4>(bytes, offset).map(u32::from_le_bytes)
}

#[doc(hidden)]
#[must_use]
pub fn read_le_u64(bytes: &[u8], offset: usize) -> Option<u64> {
    read_le_bytes::<8>(bytes, offset).map(u64::from_le_bytes)
}

#[doc(hidden)]
pub fn has_file_capabilities(fd: i32) -> io::Result<bool> {
    // Query the kernel metadata without following a second path lookup
    // SAFETY: caller supplies an open file descriptor and the attribute name is NUL-terminated
    let result = unsafe {
        nix::libc::fgetxattr(fd, c"security.capability".as_ptr(), std::ptr::null_mut(), 0)
    };
    if result >= 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    if matches!(
        error.raw_os_error(),
        Some(nix::libc::ENODATA | nix::libc::ENOTSUP)
    ) {
        Ok(false)
    } else {
        Err(error)
    }
}

/// Resolves an XDG base directory, falling back to a subdirectory under an absolute `HOME`
///
/// # Errors
///
/// Returns an error if the XDG variable is absent/relative and `HOME` is unset or relative
pub(crate) fn xdg_dir(env_var: &str, home_fallback: &str) -> io::Result<PathBuf> {
    if let Some(path) = env::var_os(env_var) {
        let path = PathBuf::from(path);
        if path.is_absolute() {
            return Ok(path);
        }
    }
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "HOME is not set"))?;
    Ok(home.join(home_fallback))
}

/// Finds the configured cache directory or the default under the home directory
///
/// # Errors
///
/// Returns an error if the default home directory is not configured
pub(crate) fn cache_root() -> io::Result<PathBuf> {
    xdg_dir("XDG_CACHE_HOME", ".cache")
}

/// Creates a private directory and checks the resulting path
///
/// # Errors
///
/// Returns an error if creation fails or the path is not a private directory
pub fn create_private_directory(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir()
        || metadata.permissions().mode() & 0o077 != 0
        || metadata.uid() != nix::unistd::geteuid().as_raw()
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Directory must be private, owned by the current user, and not a symlink",
        ));
    }
    Ok(())
}

/// Writes a new private (`0600`) file and optionally syncs it to disk
///
/// # Errors
///
/// Returns an error if the file already exists or writing fails
pub(crate) fn write_private_file(path: &Path, bytes: &[u8], sync: bool) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    if sync {
        file.sync_all()?;
    }
    Ok(())
}

fn read_regular_file(path: &Path, limit: u64, truncate: bool) -> io::Result<(Vec<u8>, bool)> {
    // FIFOs must not stall the caller and symlinks must not replace selected data
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected a regular file",
        ));
    }
    if !truncate && metadata.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "File exceeds the size limit",
        ));
    }
    let mut bytes = Vec::with_capacity(usize::try_from(metadata.len().min(limit)).unwrap_or(0));
    // A maximum limit cannot have an extra byte, but all smaller limits can
    file.take(limit.saturating_add(1)).read_to_end(&mut bytes)?;
    let exceeded =
        metadata.len() > limit || u64::try_from(bytes.len()).map_or(true, |length| length > limit);
    if exceeded {
        if !truncate {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "File exceeds the size limit",
            ));
        }
        if let Ok(max) = usize::try_from(limit) {
            bytes.truncate(max);
        }
    }
    Ok((bytes, exceeded))
}

/// Reads a regular file without following its final symlink
///
/// # Errors
///
/// Returns an error if the file cannot be read, is not regular, or exceeds the limit
pub fn read_bounded_regular(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    read_regular_file(path, limit, false).map(|(bytes, _)| bytes)
}

/// Opens an existing directory without following its final symlink
///
/// # Errors
///
/// Returns an error if the path is not a directory, is a symlink, or cannot be opened
pub(crate) fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_DIRECTORY | nix::libc::O_NOFOLLOW)
        .open(path)
}

/// Returns the `/proc/self/fd/<fd>` path anchored to an open file descriptor
#[must_use]
pub(crate) fn fd_path(file: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

/// Reads the selected process log and reports truncated or unexpected entries
///
/// # Errors
///
/// Returns an error if the directory cannot be opened or enumerated
pub fn collect_tsan_logs(
    path: &Path,
    pid: u32,
    limit: usize,
    entries_limit: usize,
) -> io::Result<(Vec<u8>, bool)> {
    // Keep an open directory handle so a replacement path cannot redirect the read
    let directory = open_directory(path)?;
    let anchored = fd_path(&directory);
    let expected = format!("report.{pid}");
    let mut truncated = false;
    for (index, entry) in fs::read_dir(&anchored)?.enumerate() {
        if index >= entries_limit {
            truncated = true;
            break;
        }
        match entry {
            Ok(entry) => {
                let name = entry.file_name();
                if name.as_bytes().starts_with(b"report.") && name != expected.as_str() {
                    truncated = true;
                }
            }
            Err(_) => truncated = true,
        }
    }
    let bytes = match read_regular_file(
        &anchored.join(expected),
        u64::try_from(limit).unwrap_or(u64::MAX),
        true,
    ) {
        Ok((data, file_truncated)) => {
            truncated |= file_truncated;
            data
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(_) => {
            truncated = true;
            Vec::new()
        }
    };
    Ok((bytes, truncated))
}
