// Tests capture output and detector status handling
// Exercises bounded text and sanitizer log collection
// Checks incomplete and invalid evidence remains visible

use witnesslane::capture::bounded_text;
use witnesslane::private::collect_tsan_logs;

#[test]
fn truncates_at_utf8_boundary() {
    let (text, truncated) = bounded_text("a🦀b".as_bytes(), 4, false);
    assert_eq!(text, "a");
    assert!(truncated);
}

#[test]
fn keeps_original_truncation_status() {
    let (text, truncated) = bounded_text(b"complete prefix", 100, true);
    assert_eq!(text, "complete prefix");
    assert!(truncated);
}

#[test]
fn bounded_text_limits() {
    for (input, max, expected, truncated) in [
        ("", 0, "", false),
        ("a🦀", 0, "", true),
        ("a🦀", 1, "a", true),
        ("a🦀", 5, "a🦀", false),
        ("a🦀", 6, "a🦀", false),
    ] {
        assert_eq!(
            bounded_text(input.as_bytes(), max, false),
            (expected.to_owned(), truncated),
            "input {input:?}, limit {max}"
        );
    }
}

#[test]
fn bounded_text_replaces_invalid_utf8() {
    let input = b"a\xffb";
    assert_eq!(bounded_text(input, 3, false), ("a".to_owned(), true));
    assert_eq!(bounded_text(input, 4, false), ("a�".to_owned(), true));
    assert_eq!(bounded_text(input, 5, false), ("a�b".to_owned(), false));
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn reviews_capture_as_supervised() {
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    use serde_json::{Value, json};
    use witnesslane::bridge::Bridge;

    let work = tempfile::tempdir().expect("create temp dir");
    let source = work.path().join("source.c");
    fs::write(&source, "int main(void) { return 0; }\n").expect("write file");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg(source)
        .arg("--verbose")
        .env("XDG_STATE_HOME", work.path().join("state"))
        .env("XDG_CACHE_HOME", crate::test_cache::shared_test_cache())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .output()
        .expect("run command");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    let stdout = std::str::from_utf8(&output.stdout).expect("decode UTF-8");
    let recording: Value =
        serde_json::from_slice(&fs::read(Path::new(stdout.trim())).expect("read file"))
            .expect("parse JSON");
    let bridge = Bridge::new().expect("read descriptor");
    let imported = bridge
        .request(&json!({"op":"review", "recording":recording}))
        .expect("operation should succeed");
    let supervised = bridge
        .request(&json!({"op":"review", "recording":recording, "provenance":"supervised"}))
        .expect("operation should succeed");
    assert_eq!(imported["ok"], true, "{imported}");
    assert_eq!(supervised["ok"], true, "{supervised}");
    // The imported result checks that the two review modes can be distinguished
    let (imported_reason, supervised_reason) = imported["checks"]
        .as_array()
        .expect("expected JSON array")
        .iter()
        .zip(
            supervised["checks"]
                .as_array()
                .expect("expected JSON array"),
        )
        .find_map(|(imported, supervised)| {
            let imported = imported["reason"].as_str()?;
            let supervised = supervised["reason"].as_str()?;
            (imported.contains("imported recording") && !supervised.contains("imported recording"))
                .then_some((imported, supervised))
        })
        .expect("a review reason distinguishes imported and supervised recordings");
    assert!(stderr.contains(supervised_reason), "{stderr}");
    assert!(!stderr.contains(imported_reason), "{stderr}");
}

#[test]
fn bounds_tsan_logs() {
    let directory = tempfile::tempdir().expect("create temp dir");
    std::fs::write(directory.path().join("report.1"), b"first\n").expect("write file");
    std::fs::write(directory.path().join("unrelated"), b"ignored").expect("write file");
    let (bytes, truncated) =
        collect_tsan_logs(directory.path(), 1, 100, 10).expect("join worker thread");
    assert_eq!(bytes, b"first\n");
    assert!(!truncated);
    let (prefix, overflow) =
        collect_tsan_logs(directory.path(), 1, 4, 10).expect("operation should succeed");
    assert_eq!(prefix, b"firs");
    assert!(overflow);
    assert!(
        collect_tsan_logs(directory.path(), 1, 100, 1)
            .expect("operation should succeed")
            .1
    );
    std::fs::write(directory.path().join("report.2"), b"second\n").expect("write file");
    let (bytes, truncated) =
        collect_tsan_logs(directory.path(), 1, 100, 10).expect("join worker thread");
    assert_eq!(bytes, b"first\n");
    assert!(truncated);
}

#[test]
fn unknown_tsan_logs_incomplete() {
    let directory = tempfile::tempdir().expect("create temp dir");
    std::fs::write(directory.path().join("report.program.1.txt"), b"diagnostic")
        .expect("write file");
    let (bytes, truncated) =
        collect_tsan_logs(directory.path(), 1, 100, 10).expect("join worker thread");
    assert_eq!(bytes, [] as [u8; 0]);
    assert!(truncated);
}

#[test]
fn refuses_nonregular_tsan_logs() {
    use std::os::unix::fs::symlink;

    let directory = tempfile::tempdir().expect("create temp dir");
    let outside = tempfile::NamedTempFile::new().expect("create temp file");
    std::fs::write(outside.path(), b"unrelated").expect("write file");
    symlink(outside.path(), directory.path().join("report.1")).expect("create symlink");
    let (bytes, truncated) =
        collect_tsan_logs(directory.path(), 1, 100, 10).expect("join worker thread");
    assert_eq!(bytes, [] as [u8; 0]);
    assert!(truncated);
    let link = directory.path().join("linked-directory");
    symlink(directory.path(), &link).expect("create symlink");
    assert!(collect_tsan_logs(&link, 1, 100, 10).is_err());
}

#[test]
fn rejects_tsan_log_fifos() {
    let directory = tempfile::tempdir().expect("create temp dir");
    nix::unistd::mkfifo(
        &directory.path().join("report.1"),
        nix::sys::stat::Mode::S_IRUSR | nix::sys::stat::Mode::S_IWUSR,
    )
    .expect("join worker thread");
    let (bytes, truncated) =
        collect_tsan_logs(directory.path(), 1, 100, 10).expect("operation should succeed");
    assert_eq!(bytes, [] as [u8; 0]);
    assert!(truncated);
}
