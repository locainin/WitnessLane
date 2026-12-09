// Runs the bundled parser and normalizer used by the local CLI
// Sends bounded requests through a private temporary executable
// Checks the helper outcome before accepting its response

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::process::{self, Limits, Termination};

const BUNDLED_HELPER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/wl-bridge"));
const MAX_REQUEST: usize = 17 * 1024 * 1024;
const MAX_RESPONSE: usize = 9 * 1024 * 1024;
const MAX_DIAGNOSTIC: usize = 16 * 1024;

fn helper_failure(
    termination: Termination,
    stderr: &[u8],
    stderr_truncated: bool,
    root: io::Result<PathBuf>,
) -> io::Error {
    let retained = &stderr[..stderr.len().min(MAX_DIAGNOSTIC)];
    let truncated = stderr_truncated || retained.len() < stderr.len();
    let digest = format!("{:x}", Sha256::digest(retained));
    let location = if retained.is_empty() {
        "no stderr".to_owned()
    } else {
        match root.and_then(|root| retain_diagnostic(root, retained)) {
            Ok(path) => format!(
                "diagnostic saved at \"{}\"",
                path.to_string_lossy().escape_debug()
            ),
            Err(error) => format!("diagnostic could not be retained ({:?})", error.kind()),
        }
    };
    let suffix = if truncated { ", truncated" } else { "" };
    io::Error::other(format!(
        "parser helper did not complete: {termination:?}; retained stderr {} bytes{suffix}, sha256={digest}; {location}",
        retained.len()
    ))
}

fn retain_diagnostic(root: PathBuf, stderr: &[u8]) -> io::Result<PathBuf> {
    crate::private::create_private_directory(&root)?;
    // Keep failure evidence outside the run directory that prelaunch cleanup removes
    let directory = tempfile::Builder::new()
        .prefix(".helper-error-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(root)?;
    let path = directory.path().join("stderr.txt");
    crate::private::write_private_file(&path, stderr, true)?;
    Ok(directory.keep().join("stderr.txt"))
}

fn helper_digest() -> &'static str {
    static DIGEST: OnceLock<String> = OnceLock::new();
    DIGEST.get_or_init(|| format!("{:x}", Sha256::digest(BUNDLED_HELPER)))
}

fn cache_directory() -> Option<PathBuf> {
    let base = crate::private::cache_root().ok()?;
    Some(base.join("witnesslane").join("bridge"))
}

fn verify_cached_helper(path: &std::path::Path) -> bool {
    let Ok(file) = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path)
    else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    let Ok(volume) = nix::sys::statvfs::fstatvfs(&file) else {
        return false;
    };
    let expected_len = u64::try_from(BUNDLED_HELPER.len()).unwrap_or(u64::MAX);
    meta.is_file()
        && meta.len() == expected_len
        && meta.nlink() == 1
        && meta.uid() == nix::unistd::geteuid().as_raw()
        && meta.permissions().mode() & 0o7777 == 0o700
        && !volume
            .flags()
            .contains(nix::sys::statvfs::FsFlags::ST_NOEXEC)
}

fn cached_helper() -> Option<PathBuf> {
    let directory = cache_directory()?;
    crate::private::create_private_directory(&directory).ok()?;
    let target = directory.join(format!("parser-{}", helper_digest()));
    if verify_cached_helper(&target) {
        return Some(target);
    }
    let mut staging = tempfile::Builder::new()
        .prefix(".parser-staging-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempfile_in(&directory)
        .ok()?;
    staging.write_all(BUNDLED_HELPER).ok()?;
    staging.as_file().sync_all().ok()?;
    if staging.persist(&target).is_err() {
        return verify_cached_helper(&target).then_some(target);
    }
    if let Ok(parent) = fs::File::open(&directory) {
        let _ = parent.sync_all();
    }
    verify_cached_helper(&target).then_some(target)
}

pub struct Bridge {
    directory: tempfile::TempDir,
    executable: PathBuf,
}

impl Bridge {
    /// Creates or reuses a private copy of the bundled parser helper
    ///
    /// # Errors
    ///
    /// Returns an error if the temporary directory or executable cannot be created
    pub fn new() -> io::Result<Self> {
        let directory = tempfile::Builder::new()
            .prefix("witnesslane-helper-")
            .tempdir()?;
        if let Some(executable) = cached_helper() {
            return Ok(Self {
                directory,
                executable,
            });
        }
        let executable = directory.path().join("parser");
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&executable)?;
        file.write_all(BUNDLED_HELPER)?;
        file.flush()?;
        // A private executable is reused for every bounded request in this capture
        drop(file);
        Ok(Self {
            directory,
            executable,
        })
    }

    /// Sends a bounded request to the parser helper
    ///
    /// # Errors
    ///
    /// Returns an error for an oversized request, helper failure, or invalid response
    pub fn request(&self, request: &Value) -> io::Result<Value> {
        let input = serde_json::to_vec(request)?;
        if input.len() > MAX_REQUEST {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "parser request is too large",
            ));
        }
        let mut command = Command::new(&self.executable);
        command
            .current_dir(self.directory.path())
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C")
            .env("TMPDIR", self.directory.path());
        let output = process::run(
            command,
            Limits {
                deadline: Duration::from_secs(30),
                output_bytes: MAX_RESPONSE,
            },
            Some(&input),
        )?;
        if output.termination != Termination::Exited(0) || output.truncated.stdout() {
            let error = helper_failure(
                output.termination,
                &output.stderr,
                output.truncated.stderr(),
                crate::recording::history::state_directory(),
            );
            return Err(if output.truncated.stdout() {
                io::Error::other(format!("{error}; parser response truncated"))
            } else {
                error
            });
        }
        serde_json::from_slice(&output.stdout).map_err(io::Error::other)
    }
}
