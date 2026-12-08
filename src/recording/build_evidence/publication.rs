// Owns staged and published evidence until the recording is committed
// Keeps failed or abandoned publications out of the retained recording

use std::fs;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use super::directory::{EvidenceFiles, OwnedDirectory, file_state, invalid, private_directory};
use super::writer::BuildEvidenceInfo;
use nix::fcntl::{RenameFlags, renameat2};

const DESTINATION: &str = "build-evidence";

impl EvidenceFiles {
    fn anchored(&self, name: &std::ffi::OsStr) -> PathBuf {
        PathBuf::from(format!("/proc/self/fd/{}", self.root.as_raw_fd())).join(name)
    }

    fn check(&self, name: &std::ffi::OsStr) -> io::Result<()> {
        private_directory(&self.root, &self.root_path)?;
        let path = self.anchored(name);
        private_directory(&self.directory, &path)?;
        // Any change since verification prevents publication or commit
        if self.blobs_state != file_state(&self.blobs, &path, "blobs")?
            || self.index_state != file_state(&self.index, &path, "index.json")?
        {
            return Err(invalid("Retained build evidence changed"));
        }
        Ok(())
    }
}

pub struct StagedBuildEvidence {
    // The root handle in files remains open until temporary cleanup finishes
    directory: OwnedDirectory,
    files: EvidenceFiles,
    path: PathBuf,
    info: BuildEvidenceInfo,
}

impl StagedBuildEvidence {
    pub(super) fn new(
        directory: OwnedDirectory,
        files: EvidenceFiles,
        info: BuildEvidenceInfo,
    ) -> Self {
        let path = files.root_path.join(
            directory
                .path()
                .file_name()
                .expect("temporary directory has a name"),
        );
        Self {
            directory,
            files,
            path,
            info,
        }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) const fn info(&self) -> &BuildEvidenceInfo {
        &self.info
    }

    pub(crate) fn publish(self) -> io::Result<PublishedBuildEvidence> {
        let name = self
            .directory
            .path()
            .file_name()
            .expect("temporary directory has a name");
        self.files.check(name)?;
        // The destination must never replace an existing file, link, or directory
        renameat2(
            &self.files.root,
            name,
            &self.files.root,
            DESTINATION,
            RenameFlags::RENAME_NOREPLACE,
        )?;
        self.directory.keep();
        let published = PublishedBuildEvidence {
            path: self.files.root_path.join(DESTINATION),
            files: self.files,
            info: self.info,
            committed: false,
        };
        published.files.check(DESTINATION.as_ref())?;
        // Record the rename before handing ownership to the caller
        published.files.root.sync_all()?;
        Ok(published)
    }
}

pub struct PublishedBuildEvidence {
    files: EvidenceFiles,
    path: PathBuf,
    info: BuildEvidenceInfo,
    committed: bool,
}

impl PublishedBuildEvidence {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) const fn info(&self) -> &BuildEvidenceInfo {
        &self.info
    }

    pub(crate) fn commit(mut self) -> io::Result<PathBuf> {
        self.files.check(DESTINATION.as_ref())?;
        self.committed = true;
        Ok(self.path.clone())
    }
}

impl Drop for PublishedBuildEvidence {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let path = self.files.anchored(DESTINATION.as_ref());
        // Never remove a replacement that no longer names the published directory
        if let (Ok(open), Ok(current)) =
            (self.files.directory.metadata(), fs::symlink_metadata(&path))
            && current.is_dir()
            && (open.dev(), open.ino()) == (current.dev(), current.ino())
            && fs::remove_dir_all(path).is_ok()
        {
            let _ = self.files.root.sync_all();
        }
    }
}
