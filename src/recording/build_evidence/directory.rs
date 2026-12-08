// Private directory and file-handle identity helpers for build evidence staging

use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use nix::fcntl::{OFlag, openat};
use nix::sys::stat::Mode;
use tempfile::TempDir;

pub(super) struct OwnedDirectory {
    temporary: Option<TempDir>,
    device: u64,
    inode: u64,
}

impl OwnedDirectory {
    pub(super) fn new(temporary: TempDir, handle: &File) -> io::Result<Self> {
        let metadata = handle.metadata()?;
        Ok(Self {
            temporary: Some(temporary),
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }

    pub(super) fn path(&self) -> &Path {
        self.temporary
            .as_ref()
            .expect("staging directory is owned")
            .path()
    }

    fn clean(&mut self) -> io::Result<()> {
        let Some(temporary) = self.temporary.take() else {
            return Ok(());
        };
        match fs::symlink_metadata(temporary.path()) {
            Ok(metadata)
                if metadata.is_dir()
                    && (metadata.dev(), metadata.ino()) == (self.device, self.inode) =>
            {
                temporary.close()
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let _ = temporary.keep();
                Ok(())
            }
            _ => {
                // A replacement belongs to someone else and must remain untouched
                let _ = temporary.keep();
                Err(invalid("Build evidence staging directory changed"))
            }
        }
    }

    pub(super) fn close(mut self) -> io::Result<()> {
        self.clean()
    }

    pub(super) fn keep(mut self) {
        let _ = self
            .temporary
            .take()
            .expect("staging directory is owned")
            .keep();
    }
}

impl Drop for OwnedDirectory {
    fn drop(&mut self) {
        let _ = self.clean();
    }
}

pub(super) fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(super) fn digest_name(name: &str) -> bool {
    // Content addresses cannot contain paths or mixed-case aliases
    witnesslane::private::is_sha256_hex(name)
}

pub(super) fn private_directory(handle: &File, path: &Path) -> io::Result<()> {
    let open = handle.metadata()?;
    let current = fs::symlink_metadata(path)?;
    if !open.is_dir()
        || !current.is_dir()
        || open.uid() != nix::unistd::getuid().as_raw()
        || open.mode() & 0o7777 != 0o700
        || (open.dev(), open.ino()) != (current.dev(), current.ino())
    {
        return Err(invalid(
            "Build evidence directory changed or is not private",
        ));
    }
    Ok(())
}

pub(super) fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_DIRECTORY | nix::libc::O_NOFOLLOW | nix::libc::O_CLOEXEC)
        .open(path)
}

pub(super) fn create_file(directory: &File, name: &str) -> io::Result<File> {
    // Exclusive creation avoids opening an existing link or file
    let fd = openat(
        directory,
        name,
        OFlag::O_RDWR | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC,
        Mode::from_bits_truncate(0o600),
    )?;
    let file = File::from(fd);
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(file)
}

#[derive(PartialEq, Eq)]
pub(super) struct FileState {
    pub(super) device: u64,
    pub(super) inode: u64,
    pub(super) mode: u32,
    pub(super) owner: u32,
    pub(super) links: u64,
    pub(super) size: u64,
    pub(super) modified: (i64, i64),
    pub(super) changed: (i64, i64),
}

pub(super) struct EvidenceFiles {
    pub(super) root: File,
    pub(super) root_path: PathBuf,
    pub(super) directory: File,
    pub(super) blobs: File,
    pub(super) index: File,
    pub(super) blobs_state: FileState,
    pub(super) index_state: FileState,
}

pub(super) fn file_state(file: &File, directory: &Path, name: &str) -> io::Result<FileState> {
    let open = file.metadata()?;
    let current = fs::symlink_metadata(directory.join(name))?;
    // The open handle and directory entry must still name one private file
    if !open.is_file()
        || !current.is_file()
        || open.uid() != nix::unistd::getuid().as_raw()
        || open.mode() & 0o7777 != 0o600
        || open.nlink() != 1
        || (open.dev(), open.ino()) != (current.dev(), current.ino())
    {
        return Err(invalid("Build evidence file changed or is not private"));
    }
    Ok(FileState {
        device: open.dev(),
        inode: open.ino(),
        mode: open.mode(),
        owner: open.uid(),
        links: open.nlink(),
        size: open.len(),
        modified: (open.mtime(), open.mtime_nsec()),
        changed: (open.ctime(), open.ctime_nsec()),
    })
}
