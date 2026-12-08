// Publishes completed recording manifests
// Keeps a previous manifest intact until replacement bytes are ready

use std::fs::OpenOptions;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy)]
pub enum Publication {
    Create,
    Replace,
}

pub fn write(directory: &Path, bytes: &[u8], publication: Publication) -> io::Result<()> {
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_DIRECTORY | nix::libc::O_NOFOLLOW)
        .open(directory)?;
    let path = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
    // Publish only after all manifest bytes have reached the temporary file
    let mut file = tempfile::NamedTempFile::new_in(&path)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    let destination = path.join("manifest.json");
    match publication {
        Publication::Create => file.persist_noclobber(destination),
        Publication::Replace => file.persist(destination),
    }
    .map_err(|error| error.error)?;
    directory.sync_all()
}
