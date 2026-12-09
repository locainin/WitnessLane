// What: Checks the compiler dependency receipt used for C semantic preflight (file digest checks chunk and limit boundaries, retains bounded private dependency inputs, detects adapted input changes).
// Why: Verifies the Rust CLI/runtime contract for the compiler dependency receipt used for C semantic preflight against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use crate::c_preflight_impl as c_preflight;

use std::fs;

use c_preflight::{
    canonical_baseline_ir, dependency_artifacts, dependency_digest, file_digest,
    parse_dependencies, verify_adapted_inputs,
};
use sha2::{Digest, Sha256};

#[test]
fn file_digest_checks_chunk_and_limit_boundaries() {
    let work = tempfile::tempdir().expect("create temp dir");
    let file = work.path().join("header.h");
    let bytes = vec![b'x'; 65_537];
    fs::write(&file, &bytes).expect("write file");

    let (digest, length) = file_digest(&file, 65_537).expect("write descriptor");
    assert_eq!(digest, format!("{:x}", Sha256::digest(&bytes)));
    assert_eq!(length, 65_537);
    assert!(file_digest(&file, 65_536).is_err());
    assert!(file_digest(work.path(), u64::MAX).is_err());
    assert!(file_digest(&work.path().join("missing"), u64::MAX).is_err());

    fs::write(&file, b"").expect("write file");
    let (digest, length) = file_digest(&file, 0).expect("write descriptor");
    assert_eq!(digest, format!("{:x}", Sha256::digest([])));
    assert_eq!(length, 0);
}

#[test]
fn retains_bounded_private_dependency_inputs() {
    let work = tempfile::tempdir().expect("create temp dir");
    let headers = [work.path().join("b.h"), work.path().join("a.h")];
    fs::write(&headers[0], b"beta\n").expect("write file");
    fs::write(&headers[1], b"alpha\n").expect("write file");
    let artifacts =
        dependency_artifacts(&headers, work.path(), work.path()).expect("write descriptor");
    let digest = format!("{:x}", Sha256::digest(&artifacts.descriptor));
    assert_eq!(
        digest,
        dependency_digest(&headers, work.path(), work.path()).expect("operation should succeed")
    );
    let entries: serde_json::Value =
        serde_json::from_slice(&artifacts.descriptor).expect("parse JSON");
    assert_eq!(entries[0]["logicalPath"], "a.h");
    assert_eq!(entries[1]["logicalPath"], "b.h");
    assert!(
        !String::from_utf8_lossy(&artifacts.descriptor)
            .contains(work.path().to_str().expect("UTF-8 path"))
    );
    for ((path, hash), entry) in artifacts
        .files
        .iter()
        .zip(entries.as_array().expect("expected JSON array"))
    {
        assert_eq!(
            hash,
            &format!("{:x}", Sha256::digest(fs::read(path).expect("read file")))
        );
        assert_eq!(
            hash,
            entry["contentSha256"]
                .as_str()
                .expect("expected JSON string")
        );
    }
    fs::write(&headers[1], b"changed\n").expect("write file");
    let changed =
        dependency_artifacts(&headers, work.path(), work.path()).expect("write descriptor");
    assert_ne!(artifacts.descriptor, changed.descriptor);

    let outside = tempfile::tempdir().expect("create temp dir");
    let private_header = outside.path().join("private.h");
    fs::write(&private_header, b"private\n").expect("write file");
    assert!(dependency_artifacts(&[private_header], work.path(), work.path()).is_err());
}

#[test]
fn detects_adapted_input_changes() {
    let work = tempfile::tempdir().expect("create temp dir");
    let source = work.path().join("source.c");
    let header = work.path().join("header.h");
    fs::write(
        &source,
        "#include \"header.h\"\nint main(void) { return VALUE; }\n",
    )
    .expect("write file");
    fs::write(&header, "#define VALUE 7\n").expect("write file");
    let source_sha256 = format!(
        "{:x}",
        Sha256::digest(fs::read(&source).expect("read file"))
    );
    let paths = vec![header.clone()];
    let expected = dependency_artifacts(&paths, work.path(), work.path()).expect("read descriptor");
    let verify = || {
        verify_adapted_inputs(
            &source,
            &source_sha256,
            &paths,
            &expected,
            work.path(),
            work.path(),
        )
    };
    verify().expect("operation should succeed");
    fs::write(&header, "#define VALUE 8\n").expect("write file");
    assert!(verify().is_err());
    fs::write(&header, "#define VALUE 7\n").expect("write file");
    verify().expect("write descriptor");
    fs::write(&source, "int main(void) { return 8; }\n").expect("write file");
    assert!(verify().is_err());
}

#[test]
fn baseline_normalizes_only_module_filename() {
    let first = "; ModuleID = '/tmp/one/source.c'\nsource_filename = \"/tmp/one/source.c\"\n@value = constant [9 x i8] c\"literal\\00\"\n";
    let second = "; ModuleID = '/tmp/two/source.c'\nsource_filename = \"/tmp/two/source.c\"\n@value = constant [9 x i8] c\"literal\\00\"\n";
    let expected =
        canonical_baseline_ir(first, "/tmp/one/source.c").expect("operation should succeed");
    assert_eq!(
        expected,
        canonical_baseline_ir(second, "/tmp/two/source.c").expect("operation should succeed")
    );
    assert!(expected.contains("c\"literal\\00\""));
    assert!(canonical_baseline_ir(first, "/tmp/two/source.c").is_err());
    let with_path = "; ModuleID = '/tmp/one/source.c'\nsource_filename = \"/tmp/one/source.c\"\n@value = constant [9 x i8] c\"/tmp/one\\00\"\n";
    assert!(
        canonical_baseline_ir(with_path, "/tmp/one/source.c")
            .expect("operation should succeed")
            .contains("c\"/tmp/one\\00\"")
    );
}

#[test]
fn rejects_malformed_dependencies() {
    let work = tempfile::tempdir().expect("create temp dir");
    let source = work.path().join("source.c");
    for input in [
        "other: source.c\n",
        "wl-dependencies: source.c source.c\n",
        "wl-dependencies: source.c bad\\q\n",
        "wl-dependencies: source.c bad#name\n",
        "wl-dependencies: source.c bad$name\n",
        "wl-dependencies: source.c\nother: x\n",
        "wl-dependencies: missing.c\n",
    ] {
        assert!(
            parse_dependencies(input.as_bytes(), work.path(), &source).is_err(),
            "{input}"
        );
    }
}
