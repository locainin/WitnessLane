// Tests private directory and file handling
// Uses temporary filesystem entries with controlled permissions
// Checks that unsafe paths do not change their targets

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};

use witnesslane::private::{create_private_directory, read_bounded_regular};

#[test]
fn creates_private_directory() {
    let root = tempfile::tempdir().expect("create temp dir");
    let directory = root.path().join("nested").join("private");
    create_private_directory(&directory).expect("join worker thread");
    assert_eq!(
        fs::metadata(directory)
            .expect("read metadata")
            .permissions()
            .mode()
            & 0o077,
        0
    );
}

#[test]
fn symlink_target_unchanged() {
    let root = tempfile::tempdir().expect("create temp dir");
    let target = root.path().join("target");
    let link = root.path().join("link");
    fs::create_dir(&target).expect("create directory");
    fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).expect("set permissions");
    symlink(&target, &link).expect("create symlink");

    assert!(create_private_directory(&link).is_err());
    assert_eq!(
        fs::metadata(target)
            .expect("read metadata")
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
}

#[test]
fn bounded_read_accepts_maximum_limit() {
    let root = tempfile::tempdir().expect("create temp dir");
    let file = root.path().join("data");
    fs::write(&file, b"data").expect("write file");
    assert_eq!(
        read_bounded_regular(&file, u64::MAX).expect("write descriptor"),
        b"data"
    );
}

#[test]
fn bounded_read_checks_exact_size() {
    let root = tempfile::tempdir().expect("create temp dir");
    let file = root.path().join("data");
    fs::write(&file, b"data").expect("write file");
    assert_eq!(
        read_bounded_regular(&file, 4).expect("write descriptor"),
        b"data"
    );
    assert!(read_bounded_regular(&file, 3).is_err());
    assert!(read_bounded_regular(&file, 0).is_err());
    fs::write(&file, b"").expect("write file");
    assert_eq!(
        read_bounded_regular(&file, 0).expect("write descriptor"),
        b""
    );
}
