// Checks retained build evidence against the independent qualification reader
// Exercises bounded streams and failed publication without retaining partial data

#[path = "../../../src/recording/build_evidence/mod.rs"]
mod build_evidence;

use std::fs;
use std::io::{self, Cursor, Read};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::Path;

use build_evidence::{BuildEvidenceWriter, MAX_BUILD_EVIDENCE_BYTES};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const RUN_ID: &str = "68c0746d-4d48-48f5-b495-16658a07ae98";

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn name(bytes: &[u8]) -> String {
    format!("blobs/{}", digest(bytes))
}

fn root() -> tempfile::TempDir {
    let root = tempfile::tempdir().expect("create temp dir");
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).expect("set permissions");
    root
}

fn writer(root: &Path) -> BuildEvidenceWriter {
    BuildEvidenceWriter::create(root, RUN_ID, 1_048_576).expect("create file")
}

fn add(writer: &mut BuildEvidenceWriter, bytes: &[u8]) {
    writer
        .add(&name(bytes), bytes.len() as u64, &mut Cursor::new(bytes))
        .expect("operation should succeed");
}

fn empty(root: &Path) {
    assert_eq!(fs::read_dir(root).expect("read directory").count(), 0);
}

struct Fragmented<'a> {
    bytes: &'a [u8],
    max_request: usize,
}

impl Read for Fragmented<'_> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        self.max_request = self.max_request.max(output.len());
        let count = output.len().min(self.bytes.len()).min(37);
        output[..count].copy_from_slice(&self.bytes[..count]);
        self.bytes = &self.bytes[count..];
        Ok(count)
    }
}

#[test]
fn retains_verified_container() {
    let root = root();
    let mut output = writer(root.path());
    let manifest = br#"{"version":2}"#;
    let data = vec![0x61; 80_000];
    let mut source = Fragmented {
        bytes: &data,
        max_request: 0,
    };
    output
        .add(&name(&data), data.len() as u64, &mut source)
        .expect("operation should succeed");
    assert!(source.max_request <= 16 * 1024);
    add(&mut output, manifest);
    let total = data.len() + manifest.len();
    let staged = output
        .finish(2, total as u64, &digest(manifest))
        .expect("finish stream");
    assert_eq!(staged.info().bytes, total as u64);
    assert_eq!(staged.info().entries, 2);
    assert_eq!(staged.info().manifest, digest(manifest));
    let mut expected = data;
    expected.extend_from_slice(manifest);
    assert_eq!(staged.info().sha256, digest(&expected));
    assert_eq!(
        fs::read(staged.path().join("blobs")).expect("read file"),
        expected
    );
    let index: Value =
        serde_json::from_slice(&fs::read(staged.path().join("index.json")).expect("read file"))
            .expect("parse JSON");
    assert_eq!(
        index,
        json!({
            "version": 1, "runId": RUN_ID, "bytes": total, "entries": 2,
            "truncated": false, "manifest": digest(manifest), "sha256": digest(&expected),
            "blobs": [
                {"name": name(&expected[..80_000]), "offset": 0, "size": 80_000},
                {"name": name(manifest), "offset": 80_000, "size": manifest.len()},
            ],
        })
    );
    assert_eq!(
        fs::metadata(staged.path())
            .expect("read metadata")
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    for entry in ["blobs", "index.json"] {
        assert_eq!(
            fs::metadata(staged.path().join(entry))
                .expect("read metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    let published = staged.publish().expect("publish archive");
    let location = published.commit().expect("commit archive");
    assert_eq!(location, root.path().join("build-evidence"));
    assert_eq!(
        fs::read(location.join("blobs")).expect("read file"),
        expected
    );
}

#[test]
fn rejects_bad_streams() {
    let root = root();
    for (blob, size, content) in [
        ("../escape".to_string(), 1, b"x".as_slice()),
        (name(b"abc"), 3, b"ab".as_slice()),
        (name(b"abc"), 3, b"abcd".as_slice()),
        (name(b"abc"), 3, b"xyz".as_slice()),
    ] {
        let mut output = writer(root.path());
        assert!(output.add(&blob, size, &mut Cursor::new(content)).is_err());
        assert!(
            output
                .add(&name(b"ok"), 2, &mut Cursor::new(b"ok"))
                .is_err()
        );
        assert!(output.finish(0, 0, &digest(b"")).is_err());
        empty(root.path());
    }
    let mut output = writer(root.path());
    add(&mut output, b"x");
    assert!(output.add(&name(b"x"), 1, &mut Cursor::new(b"x")).is_err());
    assert!(output.finish(1, 1, &digest(b"x")).is_err());
    empty(root.path());
}

#[test]
fn rejects_inconsistent_endings() {
    let root = root();
    for (count, bytes, manifest) in [
        (0, 1, digest(b"x")),
        (1, 0, digest(b"x")),
        (1, 1, digest(b"missing")),
        (1, 1, "../bad".to_string()),
    ] {
        let mut output = writer(root.path());
        add(&mut output, b"x");
        assert!(output.finish(count, bytes, &manifest).is_err());
        empty(root.path());
    }
}

#[test]
fn rejects_limits_before_reading() {
    struct NeverRead;
    impl Read for NeverRead {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            panic!("oversized input must not be read")
        }
    }
    let root = root();
    assert!(BuildEvidenceWriter::create(root.path(), RUN_ID, 0).is_err());
    assert!(
        BuildEvidenceWriter::create(root.path(), RUN_ID, MAX_BUILD_EVIDENCE_BYTES + 1).is_err()
    );
    let mut output = BuildEvidenceWriter::create(root.path(), RUN_ID, 4).expect("create file");
    assert!(output.add(&name(b"x"), 5, &mut NeverRead).is_err());
    assert!(output.finish(0, 0, &digest(b"")).is_err());
    empty(root.path());
    let mut output = writer(root.path());
    assert!(
        output
            .add(&name(b"x"), 512 * 1024 * 1024 + 1, &mut NeverRead)
            .is_err()
    );
    assert!(output.finish(0, 0, &digest(b"")).is_err());
    empty(root.path());
}

#[test]
fn rejects_invalid_roots_and_ids() {
    let root = root();
    for run in [
        "invalid",
        "68c0746d-4d48-18f5-b495-16658a07ae98",
        "68c0746d-4d48-48f5-0495-16658a07ae98",
        "68C0746D-4D48-48F5-B495-16658A07AE98",
    ] {
        assert!(BuildEvidenceWriter::create(root.path(), run, 16).is_err());
    }
    let link = root.path().join("link");
    symlink(root.path(), &link).expect("create symlink");
    assert!(BuildEvidenceWriter::create(&link, RUN_ID, 16).is_err());
    fs::remove_file(link).expect("remove file");
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o755)).expect("set permissions");
    assert!(BuildEvidenceWriter::create(root.path(), RUN_ID, 16).is_err());
}

#[test]
fn protects_published_destination() {
    let root = root();
    let destination = root.path().join("build-evidence");
    fs::write(&destination, b"existing").expect("write file");
    let mut output = writer(root.path());
    add(&mut output, b"x");
    let staged = output.finish(1, 1, &digest(b"x")).expect("finish stream");
    assert!(staged.publish().is_err());
    assert_eq!(fs::read(&destination).expect("read file"), b"existing");
    assert_eq!(
        fs::read_dir(root.path()).expect("read directory").count(),
        1
    );
}

#[test]
fn removes_uncommitted_publication() {
    let root = root();
    let mut output = writer(root.path());
    add(&mut output, b"x");
    let staged = output.finish(1, 1, &digest(b"x")).expect("finish stream");
    let published = staged.publish().expect("publish archive");
    assert!(published.path().exists());
    assert_eq!(published.info().manifest, digest(b"x"));
    drop(published);
    empty(root.path());
}
