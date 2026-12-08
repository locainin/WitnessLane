// Bind each path to bytes read from one unchanged regular file
use std::fs::{File, Metadata, OpenOptions};
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

#[derive(Debug)]
pub(super) struct Input {
    pub path: PathBuf,
    pub sha256: String,
    pub device: u64,
    pub inode: u64,
    metadata: (u32, u64, i64, i64, i64, i64),
    limit: u64,
    privileged: bool,
}

fn bad() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "file identity changed or is unsafe",
    )
}

fn fields(metadata: &Metadata) -> (u32, u64, i64, i64, i64, i64) {
    (
        metadata.mode(),
        metadata.len(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec(),
    )
}

fn open(path: &Path, no_follow: bool) -> io::Result<File> {
    // Special files must not block before the regular-file check
    let flags = nix::libc::O_NONBLOCK | if no_follow { nix::libc::O_NOFOLLOW } else { 0 };
    OpenOptions::new().read(true).custom_flags(flags).open(path)
}

fn capability(file: &File) -> io::Result<bool> {
    witnesslane::private::has_file_capabilities(file.as_raw_fd())
}

impl Input {
    pub fn read(path: &Path, limit: u64, privileged: bool) -> io::Result<(Self, Vec<u8>)> {
        let file = open(path, false)?;
        Self::read_file(path, &file, limit, privileged)
    }

    pub fn read_no_follow(
        path: &Path,
        limit: u64,
        privileged: bool,
    ) -> io::Result<(Self, Vec<u8>)> {
        let file = open(path, true)?;
        Self::read_file(path, &file, limit, privileged)
    }

    fn validate_before(file: &File, limit: u64, privileged: bool) -> io::Result<Metadata> {
        let before = file.metadata()?;
        if !before.is_file()
            || before.ino() == 0
            || before.len() == 0
            || before.len() > limit
            || privileged && (before.mode() & 0o6000 != 0 || capability(file)?)
        {
            return Err(bad());
        }
        Ok(before)
    }

    fn finish_identity(
        path: &Path,
        file: &File,
        before: &Metadata,
        total: Option<u64>,
        sha256: String,
        limit: u64,
        privileged: bool,
    ) -> io::Result<Self> {
        let after = file.metadata()?;
        if before.dev() != after.dev()
            || before.ino() != after.ino()
            || fields(before) != fields(&after)
            || total != Some(before.len())
        {
            return Err(bad());
        }
        Ok(Self {
            path: path.to_owned(),
            sha256,
            device: before.dev(),
            inode: before.ino(),
            metadata: fields(before),
            limit,
            privileged,
        })
    }

    fn read_file(
        path: &Path,
        file: &File,
        limit: u64,
        privileged: bool,
    ) -> io::Result<(Self, Vec<u8>)> {
        let before = Self::validate_before(file, limit, privileged)?;
        let mut bytes = Vec::with_capacity(usize::try_from(before.len().min(limit)).unwrap_or(0));
        file.take(limit.saturating_add(1)).read_to_end(&mut bytes)?;
        let identity = Self::finish_identity(
            path,
            file,
            &before,
            u64::try_from(bytes.len()).ok(),
            format!("{:x}", Sha256::digest(&bytes)),
            limit,
            privileged,
        )?;
        Ok((identity, bytes))
    }

    fn digest_file(path: &Path, mut file: &File, limit: u64, privileged: bool) -> io::Result<Self> {
        let before = Self::validate_before(file, limit, privileged)?;
        let mut digest = Sha256::new();
        let mut buffer = [0_u8; 16_384];
        let mut total = 0_u64;
        loop {
            let count = file.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            let count_bytes = u64::try_from(count).map_err(|_| bad())?;
            total = total.checked_add(count_bytes).ok_or_else(bad)?;
            if total > limit {
                return Err(bad());
            }
            digest.update(&buffer[..count]);
        }
        Self::finish_identity(
            path,
            file,
            &before,
            Some(total),
            format!("{:x}", digest.finalize()),
            limit,
            privileged,
        )
    }

    fn verify_with(&self, no_follow: bool) -> io::Result<()> {
        let file = open(&self.path, no_follow)?;
        let actual = Self::digest_file(&self.path, &file, self.limit, self.privileged)?;
        if !self.same_identity(&actual) {
            return Err(bad());
        }
        Ok(())
    }

    pub fn verify(&self) -> io::Result<()> {
        self.verify_with(false)
    }

    pub fn same_identity(&self, other: &Self) -> bool {
        self.path == other.path
            && self.device == other.device
            && self.inode == other.inode
            && self.sha256 == other.sha256
            && self.metadata == other.metadata
    }

    pub const fn size(&self) -> u64 {
        self.metadata.1
    }

    pub fn verify_no_follow(&self) -> io::Result<()> {
        self.verify_with(true)
    }
}

pub(super) fn empty_preload(path: &Path) -> io::Result<()> {
    match open(path, false) {
        Ok(mut file) => {
            let before = file.metadata()?;
            if !before.is_file() || before.len() != 0 {
                return Err(bad());
            }
            let mut byte = [0];
            if file.read(&mut byte)? != 0 {
                return Err(bad());
            }
            let after = file.metadata()?;
            if before.dev() != after.dev()
                || before.ino() != after.ino()
                || fields(&before) != fields(&after)
            {
                return Err(bad());
            }
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}
