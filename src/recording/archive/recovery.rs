// Tracks archive files until their recording manifest is published
// Reclaims only the original unfinished file after an interrupted capture

use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use super::{ARCHIVE, PENDING};

const MARKER: &str = ".events.ndjson.unpublished";

pub(super) fn directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_DIRECTORY | nix::libc::O_NOFOLLOW)
        .open(path)
}

pub(super) fn anchor(directory: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()))
}

fn same_file(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    left.dev() == right.dev() && left.ino() == right.ino()
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid archive recovery marker",
    )
}

pub(super) struct Marker {
    directory: File,
    identity: fs::Metadata,
    committed: bool,
}

impl Marker {
    pub(super) fn create(directory: File, archive: &File) -> io::Result<Self> {
        let identity = archive.metadata()?;
        if !identity.is_file() || identity.nlink() != 1 {
            return Err(invalid());
        }
        let path = anchor(&directory);
        // The extra link keeps this inode reserved even if its path is replaced
        fs::hard_link(path.join(PENDING), path.join(MARKER)).map_err(|error| {
            io::Error::new(
                error.kind(),
                format!("Event archive recovery needs hard links: {error}"),
            )
        })?;
        let marker = fs::symlink_metadata(path.join(MARKER))?;
        if !marker.is_file() || !same_file(&identity, &marker) || marker.nlink() != 2 {
            return Err(invalid());
        }
        directory.sync_all()?;
        Ok(Self {
            directory,
            identity,
            committed: false,
        })
    }

    pub(super) fn path(&self) -> PathBuf {
        anchor(&self.directory)
    }

    pub(super) fn sync(&self) -> io::Result<()> {
        self.directory.sync_all()
    }

    pub(super) fn complete(&mut self) -> io::Result<()> {
        if !fs::symlink_metadata(self.path().join("manifest.json"))?.is_file() {
            return Err(invalid());
        }
        self.sync()?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for Marker {
    fn drop(&mut self) {
        let marker = self.path().join(MARKER);
        // A visible manifest may not be durable if its directory sync failed
        if !self.committed
            && fs::symlink_metadata(self.path().join("manifest.json"))
                .is_ok_and(|metadata| metadata.is_file())
        {
            return;
        }
        if fs::symlink_metadata(marker).is_ok_and(|current| same_file(&self.identity, &current)) {
            let _ = recover(&self.directory);
        }
    }
}

pub(super) fn recover(directory: &File) -> io::Result<()> {
    let path = anchor(directory);
    let marker_path = path.join(MARKER);
    let marker = match OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(&marker_path)
    {
        Ok(marker) => marker,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let identity = marker.metadata()?;
    if !identity.is_file() {
        return Err(invalid());
    }

    let complete = match fs::symlink_metadata(path.join("manifest.json")) {
        Ok(metadata) => metadata.is_file(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    let mut owned = Vec::new();
    for name in [ARCHIVE, PENDING] {
        let candidate = path.join(name);
        match fs::symlink_metadata(&candidate) {
            Ok(info) if info.is_file() && same_file(&identity, &info) => owned.push(name),
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
    }
    let mut expected_links = 1 + u64::try_from(owned.len()).map_err(|_| invalid())?;
    if identity.nlink() != expected_links {
        // A renamed file is safe to keep; unknown links must never be removed
        if !owned.is_empty() || identity.nlink() < expected_links {
            return Err(invalid());
        }
        expected_links = identity.nlink();
    }
    if complete && !owned.contains(&ARCHIVE) && (!owned.is_empty() || expected_links == 1) {
        return Err(invalid());
    }
    if complete {
        // Make the manifest durable before discarding the recovery marker
        directory.sync_all()?;
    }
    for name in owned {
        if complete && name == ARCHIVE {
            continue;
        }
        let candidate = path.join(name);
        let info = fs::symlink_metadata(&candidate)?;
        if !info.is_file() || !same_file(&identity, &info) || info.nlink() != expected_links {
            return Err(invalid());
        }
        fs::remove_file(candidate)?;
        expected_links -= 1;
    }
    // Persist removals before making the recovery marker disappear
    directory.sync_all()?;
    let current = fs::symlink_metadata(&marker_path)?;
    if !current.is_file() || !same_file(&identity, &current) || current.nlink() != expected_links {
        return Err(invalid());
    }
    fs::remove_file(marker_path)?;
    directory.sync_all()
}
