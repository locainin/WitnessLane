// Owns the private observer build cache and frozen in-memory artifacts
// Rejects shared, linked, or foreign-owned cache paths and files

use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

use super::{Builder, ObserverArtifacts};

pub(super) fn cache_key(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part);
    }
    format!("{:x}", hasher.finalize())
}

pub(super) fn file_digest(path: &Path) -> io::Result<Vec<u8>> {
    let mut digest = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut digest)?;
    Ok(digest.finalize().to_vec())
}

// Cache paths may not cross another user's writable directory or a symlink
fn cache_directory(path: &Path, create: bool) -> Option<()> {
    if !path.is_absolute() {
        return None;
    }
    // The effective user owns private entries created by this process
    let uid = nix::unistd::Uid::effective().as_raw();
    let mut current = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir | Component::Normal(_) => current.push(component),
            _ => return None,
        }
        if create && !current.exists() {
            match fs::DirBuilder::new().mode(0o700).create(&current) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(_) => return None,
            }
        }
        let metadata = fs::symlink_metadata(&current).ok()?;
        if !metadata.is_dir() || (metadata.uid() != uid && metadata.uid() != 0) {
            return None;
        }
        let mode = metadata.permissions().mode();
        if mode & 0o022 != 0 && !(metadata.uid() == 0 && mode & 0o1000 != 0) {
            return None;
        }
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.uid() != uid || metadata.permissions().mode() & 0o077 != 0 {
        return None;
    }
    Some(())
}

fn observer_cache_hit(cache_root: Option<&Path>, key: &str, name: &str) -> Option<PathBuf> {
    let root = cache_root?;
    cache_directory(root, false)?;
    let directory = root.join(key);
    cache_directory(&directory, false)?;
    let artifact = directory.join(name);
    let file_meta = fs::symlink_metadata(&artifact).ok()?;
    // Do not load another user's file, a link, or a shared artifact
    if !file_meta.is_file()
        || file_meta.uid() != nix::unistd::Uid::effective().as_raw()
        || file_meta.nlink() != 1
        || file_meta.permissions().mode() & 0o077 != 0
    {
        return None;
    }
    Some(artifact)
}

fn lock_observer_bucket(cache_root: Option<&Path>, key: &str) -> Option<fs::File> {
    let root = cache_root?;
    cache_directory(root, true)?;
    let directory = root.join(key);
    cache_directory(&directory, true)?;
    let lock_path = directory.join(".build.lock");
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(&lock_path)
        .ok()?;
    let meta = lock.metadata().ok()?;
    if !meta.is_file()
        || meta.uid() != nix::unistd::Uid::effective().as_raw()
        || meta.permissions().mode() & 0o077 != 0
    {
        return None;
    }
    let started = std::time::Instant::now();
    loop {
        match lock.try_lock() {
            Ok(()) => return Some(lock),
            Err(fs::TryLockError::WouldBlock) => {
                if crate::process::cancellation_requested()
                    || started.elapsed() >= std::time::Duration::from_secs(180)
                {
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(fs::TryLockError::Error(_)) => return None,
        }
    }
}

fn store_observer_cache(
    cache_root: Option<&Path>,
    key: &str,
    name: &str,
    built: &Path,
    replace_existing: bool,
) -> Option<PathBuf> {
    let root = cache_root?;
    cache_directory(root, true)?;
    let directory = root.join(key);
    cache_directory(&directory, true)?;
    // Never replace a published content-addressed artifact while peers may verify its digest
    if !replace_existing && let Some(existing) = observer_cache_hit(cache_root, key, name) {
        return Some(existing);
    }
    let temp = directory.join(format!(
        ".{name}.{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let result = (|| -> io::Result<PathBuf> {
        let mut source = fs::File::open(built)?;
        let mut target = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&temp)?;
        io::copy(&mut source, &mut target)?;
        target.sync_all()?;
        drop(target);
        let destination = directory.join(name);
        fs::rename(&temp, &destination)?;
        if let Ok(dir) = fs::File::open(&directory) {
            let _ = dir.sync_all();
        }
        Ok(destination)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.ok()
}

impl ObserverArtifacts {
    pub const fn freeze(&mut self) {
        // Later companion builds must never reread files changed by the native target
        self.frozen = true;
    }
}

impl Builder<'_> {
    pub(super) fn cached_artifact(&mut self, key: &str, name: &str) -> io::Result<Option<PathBuf>> {
        self.cached_artifact_validated(key, name, |_| true)
    }

    pub(super) fn cached_artifact_validated(
        &mut self,
        key: &str,
        name: &str,
        validate_disk: impl FnOnce(&Path) -> bool,
    ) -> io::Result<Option<PathBuf>> {
        if let Some(artifacts) = &self.observer_artifacts {
            if let Some(bytes) = artifacts.files.get(key) {
                let path = self.directory.join(name);
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o700)
                    .open(&path)?;
                file.write_all(bytes)?;
                return Ok(Some(path));
            }
            if artifacts.frozen {
                return Ok(None);
            }
        }
        let Some(path) = observer_cache_hit(self.observer_cache.as_deref(), key, name) else {
            return Ok(None);
        };
        if !validate_disk(&path) {
            return Ok(None);
        }
        if let Some(artifacts) = &mut self.observer_artifacts {
            let bytes = crate::private::read_bounded_regular(&path, 32 * 1024 * 1024)?;
            artifacts.files.insert(key.to_owned(), bytes);
        }
        Ok(Some(path))
    }

    pub(super) fn lock_cache_bucket(&self, key: &str) -> Option<fs::File> {
        if self.observer_artifacts.as_ref().is_some_and(|a| a.frozen) {
            return None;
        }
        lock_observer_bucket(self.observer_cache.as_deref(), key)
    }

    pub(super) fn built_artifact(
        &mut self,
        key: &str,
        name: &str,
        path: PathBuf,
    ) -> io::Result<PathBuf> {
        if let Some(artifacts) = &mut self.observer_artifacts {
            let bytes = crate::private::read_bounded_regular(&path, 32 * 1024 * 1024)?;
            artifacts.files.insert(key.to_owned(), bytes);
            if artifacts.frozen {
                return Ok(path);
            }
        }
        Ok(
            store_observer_cache(self.observer_cache.as_deref(), key, name, &path, false)
                .unwrap_or(path),
        )
    }

    pub(super) fn store_fast_artifact(
        &mut self,
        key: &str,
        name: &str,
        path: &Path,
    ) -> io::Result<Option<PathBuf>> {
        if let Some(artifacts) = &mut self.observer_artifacts {
            let bytes = crate::private::read_bounded_regular(path, 32 * 1024 * 1024)?;
            artifacts.files.insert(key.to_owned(), bytes);
            if artifacts.frozen {
                return Ok(None);
            }
        }
        Ok(store_observer_cache(
            self.observer_cache.as_deref(),
            key,
            name,
            path,
            true,
        ))
    }
}
