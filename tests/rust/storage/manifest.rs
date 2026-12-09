// Tests publication of completion manifests
// Exercises replacement, collisions, and interrupted writes

use crate::manifest_impl as manifest;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

use manifest::{Publication, write};

#[test]
fn publishes_and_replaces() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let path = directory.path().join("manifest.json");
    write(directory.path(), b"first", Publication::Create).expect("write file");
    assert_eq!(fs::read(&path).expect("read file"), b"first");
    assert_eq!(
        fs::metadata(&path)
            .expect("read metadata")
            .permissions()
            .mode()
            & 0o077,
        0
    );
    assert!(write(directory.path(), b"collision", Publication::Create).is_err());
    assert_eq!(fs::read(&path).expect("read file"), b"first");
    write(directory.path(), b"second", Publication::Replace).expect("write file");
    assert_eq!(fs::read(path).expect("read file"), b"second");
    assert_eq!(
        fs::read_dir(directory.path())
            .expect("read directory")
            .count(),
        1
    );
}

#[test]
fn failed_write_preserves_manifest() {
    const ROOT: &str = "WL_TEST_MANIFEST_ROOT";
    if let Some(root) = std::env::var_os(ROOT) {
        let root = std::path::Path::new(&root);
        let path = root.join("manifest.json");
        let oversized = vec![b'x'; 8192];
        assert!(write(root, &oversized, Publication::Create).is_err());
        assert!(!path.exists());
        assert_eq!(fs::read_dir(root).expect("read directory").count(), 0);
        fs::write(&path, b"previous").expect("write file");
        assert!(write(root, &oversized, Publication::Replace).is_err());
        assert_eq!(fs::read(path).expect("read file"), b"previous");
        assert_eq!(fs::read_dir(root).expect("read directory").count(), 1);
        return;
    }

    let directory = tempfile::tempdir().expect("create temp dir");
    // Keep the file size limit inside this test child
    let output = Command::new("bash")
        .args([
            "-c",
            "ulimit -f 1 && trap '' XFSZ && exec \"$@\"",
            "manifest-test",
        ])
        .arg(std::env::current_exe().expect("locate test executable"))
        .args([
            "--exact",
            "manifest::failed_write_preserves_manifest",
            "--nocapture",
        ])
        .env(ROOT, directory.path())
        .output()
        .expect("run command");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
