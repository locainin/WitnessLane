// Tests authored source input validation
// Reads temporary files with varied bytes and file types
// Checks source limits and exact UTF-8 handling

use std::fs;
use std::os::unix::fs::symlink;

use witnesslane::source::{MAX_DOCUMENT_BYTES, read_document};

#[test]
fn preserves_exact_utf8() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let path = directory.path().join("input.c");
    let original = "// café 🦀\r\nint main(void) { return 0; }\r\n";
    fs::write(&path, original).expect("write file");

    assert_eq!(read_document(&path).expect("write descriptor"), original);
}

#[test]
fn rejects_symlinks_and_directories() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let original = directory.path().join("original");
    let link = directory.path().join("link");
    fs::write(&original, "int x;").expect("write file");
    symlink(&original, &link).expect("create symlink");

    assert!(read_document(&link).is_err());
    assert!(read_document(directory.path()).is_err());
}

#[test]
fn rejects_invalid_source_bytes() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let path = directory.path().join("input");
    fs::write(&path, [0xff]).expect("write file");
    assert!(read_document(&path).is_err());

    fs::write(
        &path,
        "🦀".repeat(usize::try_from(MAX_DOCUMENT_BYTES).expect("convert value") / 4 + 1),
    )
    .expect("write file");
    assert!(read_document(&path).is_err());
}

#[test]
fn accepts_maximum_source_bytes() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let path = directory.path().join("input");
    let content = "🦀".repeat(usize::try_from(MAX_DOCUMENT_BYTES).expect("convert value") / 4);
    fs::write(&path, &content).expect("write file");

    assert_eq!(read_document(&path).expect("write descriptor"), content);
}
