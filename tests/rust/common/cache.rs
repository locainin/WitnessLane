// Shared private compiler cache for Rust integration tests
// Reuses compiled observer and TSan artifacts while keeping run state isolated per test

use std::fs::{self, DirBuilder};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

static FALLBACK_CACHE: OnceLock<tempfile::TempDir> = OnceLock::new();

fn is_private_directory(path: &Path, uid: u32) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| {
        meta.is_dir() && meta.uid() == uid && (meta.permissions().mode() & 0o777) == 0o700
    })
}

/// Returns a private shared compiler cache directory for integration tests.
///
/// # Panics
/// Panics if a fallback temporary cache directory cannot be created.
pub fn shared_test_cache() -> PathBuf {
    if let Some(configured) = std::env::var_os("WITNESSLANE_TEST_CACHE")
        && !configured.is_empty()
    {
        return PathBuf::from(configured);
    }
    let uid = nix::unistd::Uid::effective().as_raw();
    let shared = std::env::temp_dir().join(format!("witnesslane-rust-test-cache-{uid}"));
    if !is_private_directory(&shared, uid) {
        let _ = DirBuilder::new().mode(0o700).create(&shared);
    }
    if is_private_directory(&shared, uid) {
        return shared;
    }
    FALLBACK_CACHE
        .get_or_init(|| tempfile::tempdir().expect("create fallback test cache"))
        .path()
        .to_path_buf()
}
