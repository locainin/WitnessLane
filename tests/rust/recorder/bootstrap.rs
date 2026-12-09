// What: Checks bootstrap isolation from target wrappers and descriptor allocation (application open interposer, application fstat interposer, application syscall interposer).
// Why: Verifies the Rust CLI/runtime contract for bootstrap isolation from target wrappers and descriptor allocation against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde_json::Value;
use witnesslane::process::{Limits, Result, Termination, run, run_recorded};

const LIMITS: Limits = Limits {
    deadline: Duration::from_secs(5),
    output_bytes: 4096,
};

fn build_target(executable: &Path, source: &str, mode: Option<&str>) {
    let mut command = Command::new("cc");
    command.current_dir(env!("CARGO_MANIFEST_DIR")).args([
        "-std=c11",
        "-O0",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-pthread",
        "-I",
        "native/generic",
        "-I",
        "native/recorder",
    ]);
    if let Some(mode) = mode {
        command.arg(format!("-D{mode}"));
    }
    let build = command
        .args([
            source,
            "native/generic/locks.c",
            "native/generic/lock-threads.c",
            "native/generic/lock-barriers.c",
            "native/recorder/witness.c",
            "native/recorder/witness-events.c",
            "native/recorder/transport.c",
            "-o",
        ])
        .arg(executable)
        .output()
        .expect("run C compiler");
    assert!(
        build.status.success(),
        "fixture compilation failed: {}",
        String::from_utf8_lossy(&build.stderr)
    );
}

fn target(executable: &Path) -> Command {
    let mut command = Command::new(executable);
    // SAFETY: close is async-signal-safe and changes only the child's descriptors
    unsafe {
        command.pre_exec(|| {
            nix::libc::close(3);
            nix::libc::close(4);
            Ok(())
        });
    }
    command
}

fn assert_success(result: &Result, mode: &str) {
    assert_eq!(
        result.termination,
        Termination::Exited(0),
        "{mode}: stderr={} stdout={}",
        String::from_utf8_lossy(&result.stderr),
        String::from_utf8_lossy(&result.stdout)
    );
}

fn assert_recorded(result: &Result) {
    assert!(!result.truncated.raw(), "event stream was incomplete");
    assert!(!result.truncated.native(), "native stream was incomplete");
    for (bytes, kind) in [
        (&result.raw, "valueread"),
        (&result.native, "lock-acquired"),
    ] {
        let records: Vec<Value> = bytes
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("valid recorder JSON"))
            .collect();
        assert!(
            records.iter().any(|record| {
                record["site"] == "bootstrap"
                    && record["kind"] == kind
                    && (kind != "valueread" || record["value"] == "29")
            }),
            "missing {kind} record: {records:?}"
        );
    }
}

fn assert_interposer(mode: &str) {
    let work = tempfile::tempdir().expect("create test directory");
    let executable = work.path().join("target");
    build_target(
        &executable,
        "tests/fixtures/native/recorder/bootstrap-interpose.c",
        Some(mode),
    );
    let direct = run(target(&executable), LIMITS, None).expect("run direct target");
    assert_success(&direct, "direct target");
    let recorded = run_recorded(target(&executable), LIMITS, 64 * 1024, 64 * 1024)
        .expect("run recorded target");
    assert_success(&recorded, mode);
    assert_recorded(&recorded);
}

#[test]
fn application_open_interposer() {
    assert_interposer("INTERPOSE_OPEN");
}

#[test]
fn application_syscall_interposer() {
    assert_interposer("INTERPOSE_SYSCALL");
}

#[test]
fn invalid_bootstrap_bypasses_exit_interposer() {
    let work = tempfile::tempdir().expect("create test directory");
    let executable = work.path().join("target");
    build_target(
        &executable,
        "tests/fixtures/native/recorder/bootstrap-interpose.c",
        Some("INTERPOSE_EXIT"),
    );
    let mut command = target(&executable);
    command.env_remove("WL_OBSERVER_TRANSPORT");
    let direct = run(command, LIMITS, None).expect("run direct target");
    assert_success(&direct, "direct target");
    let mut command = target(&executable);
    command.env_remove("WL_OBSERVER_TRANSPORT").arg("exit");
    let wrapped = run(command, LIMITS, None).expect("run exit wrapper control");
    assert_eq!(wrapped.termination, Termination::Exited(42));

    let valid_token = "00000000000000000000000000000000";
    let cases = [
        String::new(),
        "1234".to_owned(),
        format!("g{}:10:11", &valid_token[1..]),
        valid_token.to_owned(),
        format!("{valid_token}:10"),
        format!("{valid_token}:3:4"),
        format!("{valid_token}:10:10"),
        format!("{valid_token}:2147483648:11"),
        format!("{valid_token}:10:11trailing"),
        format!("{valid_token}:2147483647:2147483646"),
    ];
    for metadata in cases {
        let mut command = target(&executable);
        command.env("WL_OBSERVER_TRANSPORT", &metadata);
        let result = run(command, LIMITS, None).expect("run invalid bootstrap target");
        assert_eq!(
            result.termination,
            Termination::Exited(125),
            "invalid metadata {metadata:?}"
        );
    }

    // Correctly sized regular files still lack the seals required for a channel
    let first_path = work.path().join("unsealed-first");
    let second_path = work.path().join("unsealed-second");
    let first = inherited_file(&first_path);
    let second = inherited_file(&second_path);
    for path in [&first_path, &second_path] {
        OpenOptions::new()
            .write(true)
            .open(path)
            .expect("open unsealed file")
            .set_len(64 + 1032)
            .expect("size unsealed file");
    }
    let first_fd = first.as_raw_fd();
    let second_fd = second.as_raw_fd();
    let mut unsealed = target(&executable);
    unsealed.env(
        "WL_OBSERVER_TRANSPORT",
        format!("{valid_token}:{first_fd}:{second_fd}"),
    );
    // SAFETY: fcntl is async-signal-safe and changes only the child's flags
    unsafe {
        unsealed.pre_exec(move || {
            if nix::libc::fcntl(first_fd, nix::libc::F_SETFD, 0) < 0
                || nix::libc::fcntl(second_fd, nix::libc::F_SETFD, 0) < 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let result = run(unsealed, LIMITS, None).expect("run unsealed bootstrap target");
    assert_eq!(result.termination, Termination::Exited(125));
    for path in [&first_path, &second_path] {
        let bytes = fs::read(path).expect("read unsealed file");
        assert_eq!(bytes.len(), 64 + 1032);
        assert_eq!(&bytes[..6], b"abcdef");
        assert!(bytes[6..].iter().all(|byte| *byte == 0));
    }
}

#[test]
fn bootstrap_releases_descriptors() {
    let work = tempfile::tempdir().expect("create test directory");
    let executable = work.path().join("target");
    build_target(
        &executable,
        "tests/fixtures/native/recorder/bootstrap-fds.c",
        None,
    );
    let direct = run(target(&executable), LIMITS, None).expect("run direct target");
    assert_success(&direct, "direct target");
    assert_eq!(direct.stdout, b"0 0 3 4\n", "unexpected baseline state");

    let recorded = run_recorded(target(&executable), LIMITS, 64 * 1024, 64 * 1024)
        .expect("run recorded target");
    assert_success(&recorded, "recorded target");
    assert_eq!(
        recorded.stdout, direct.stdout,
        "bootstrap changed target descriptor availability or allocation"
    );
    assert_recorded(&recorded);
}

fn inherited_file(path: &Path) -> OwnedFd {
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(path)
        .expect("create inherited file");
    file.write_all(b"abcdef").expect("seed inherited file");
    file.seek(SeekFrom::Start(2)).expect("set inherited offset");
    let fd = nix::fcntl::fcntl(&file, nix::fcntl::FcntlArg::F_DUPFD_CLOEXEC(10))
        .expect("duplicate inherited file");
    // SAFETY: fcntl created this descriptor and no other owner closes it
    unsafe { OwnedFd::from_raw_fd(fd) }
}
