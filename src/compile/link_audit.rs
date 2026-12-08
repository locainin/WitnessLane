// Prepares one private audited link and retains its expected tool identities

use std::fs;
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::{c_preflight, tooling};

pub(super) struct LinkAuditSession {
    directory: tempfile::TempDir,
    wrapper: PathBuf,
    wrapper_device: u64,
    wrapper_inode: u64,
    linker: PathBuf,
    linker_sha256: String,
    wrapper_sha256: String,
    token: String,
    work: PathBuf,
}

impl LinkAuditSession {
    pub(super) fn new(work: &Path, executable: &Path) -> io::Result<Self> {
        let work = std::path::absolute(work)?;
        let metadata = fs::symlink_metadata(&work)?;
        if work.canonicalize()? != work
            || !executable.is_absolute()
            || !metadata.is_dir()
            || metadata.uid() != nix::unistd::Uid::effective().as_raw()
            || metadata.permissions().mode() & 0o077 != 0
        {
            return Err(io::Error::other(
                "Invalid linker audit workspace or executable",
            ));
        }
        let directory = tempfile::Builder::new()
            .prefix("link-audit-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(&work)?;
        let linker = tooling::find_tool("ld.lld")?;
        let linker_sha256 = c_preflight::file_digest(&linker, c_preflight::MAX_COMPILER_BYTES)?.0;
        let wrapper_sha256 =
            c_preflight::file_digest(executable, c_preflight::MAX_COMPILER_BYTES)?.0;
        // The auditor consumes this token once before starting the linker
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        crate::private::write_private_file(
            &directory.path().join("authorization"),
            token.as_bytes(),
            false,
        )?;
        let wrapper = work.join("wl-linker-audit");
        symlink(executable, &wrapper)?;
        let metadata = match fs::symlink_metadata(&wrapper) {
            Ok(metadata) => metadata,
            Err(error) => {
                let _ = fs::remove_file(&wrapper);
                return Err(error);
            }
        };
        Ok(Self {
            directory,
            wrapper,
            wrapper_device: metadata.dev(),
            wrapper_inode: metadata.ino(),
            linker,
            linker_sha256,
            wrapper_sha256,
            token,
            work,
        })
    }

    pub(super) fn wrapper(&self) -> &Path {
        &self.wrapper
    }

    pub(super) fn environment(&self) -> [(&'static str, String); 4] {
        [
            (
                "WL_LINKER_AUDIT_LINKER",
                self.linker.to_string_lossy().into_owned(),
            ),
            ("WL_LINKER_AUDIT_SHA256", self.linker_sha256.clone()),
            (
                "WL_LINKER_AUDIT_DIR",
                self.directory.path().to_string_lossy().into_owned(),
            ),
            ("WL_LINKER_AUDIT_TOKEN", self.token.clone()),
        ]
    }

    pub(crate) fn claim(&self, output: &Path) -> Value {
        json!({"work":self.work, "directory":self.directory.path(), "linker":self.linker,
            "wrapper":self.wrapper, "linkerSha256":self.linker_sha256, "wrapperSha256":self.wrapper_sha256,
            "output":output})
    }
}

impl Drop for LinkAuditSession {
    fn drop(&mut self) {
        // Leave a replacement alone if the private path was changed
        if fs::symlink_metadata(&self.wrapper).is_ok_and(|metadata| {
            metadata.file_type().is_symlink()
                && metadata.dev() == self.wrapper_device
                && metadata.ino() == self.wrapper_inode
        }) {
            let _ = fs::remove_file(&self.wrapper);
        }
    }
}
