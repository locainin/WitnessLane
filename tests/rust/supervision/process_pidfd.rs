// What: Exercises pidfd-backed process supervision, reap-gap races, process-group signal denial, deadlines, and broker I/O failures.
// Why: The supervisor must terminate runaway or re-grouped target processes without PID-reuse hazards or hanging on broker errors.
// Expected: Deadlines and cancellations reliably kill the target group; broker failures return EIO cleanly without leaking children.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use witnesslane::process::{Limits, Termination, run};

const LIMITS: Limits = Limits {
    deadline: Duration::from_secs(5),
    output_bytes: 4096,
};

fn compile(source: &str, output: &Path, shared: bool) {
    let mut compiler = Command::new("cc");
    compiler.args(["-Wall", "-Wextra", "-Werror"]);
    if shared {
        compiler.args(["-shared", "-fPIC"]);
    }
    let result = compiler
        .arg(source)
        .args(["-o"])
        .arg(output)
        .output()
        .expect("run command");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

fn assert_success(output: &std::process::Output) {
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn output_with_deadline(command: &mut Command, timeout: Duration) -> std::process::Output {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn child process");
    let deadline = Instant::now() + timeout;
    loop {
        if child.try_wait().expect("spawn process").is_some() {
            return child.wait_with_output().expect("collect child output");
        }
        if Instant::now() >= deadline {
            child.kill().expect("send signal");
            let output = child.wait_with_output().expect("collect child output");
            panic!(
                "isolated check timed out: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn reaped_between_check_and_signal() {
    if std::env::var_os("WL_REAP_GAP_CHILD").is_some() {
        let result = run(Command::new("true"), LIMITS, None);
        assert!(
            result.is_err(),
            "the injected reaper must consume the exit status"
        );
        return;
    }
    let dir = tempfile::tempdir().expect("create temp dir");
    let library = dir.path().join("reap_gap.so");
    let marker = dir.path().join("events");
    compile("tests/fixtures/native/process/reap-gap.c", &library, true);
    let output = Command::new(std::env::current_exe().expect("locate test executable"))
        .args([
            "--exact",
            "process_pidfd::reaped_between_check_and_signal",
            "--nocapture",
        ])
        .env("LD_PRELOAD", library)
        .env("WL_REAP_GAP_CHILD", "1")
        .env("WL_REAP_GAP_MARKER", &marker)
        .output()
        .expect("run command");
    assert_success(&output);
    let events = fs::read_to_string(marker).expect("read file as UTF-8");
    assert!(
        events.contains("reaped\n"),
        "the interleaving did not occur: {events:?}"
    );
    assert!(
        !events.contains("numeric-group-signal"),
        "a numeric group was signaled after reaping: {events:?}"
    );
}

#[test]
fn unavailable_group_signal_refuses_target() {
    if let Some(root) = std::env::var_os("WL_NO_GROUP_SIGNAL_ROOT") {
        let marker = Path::new(&root).join("started");
        let mut target = Command::new("sh");
        target.args(["-c", "printf started > \"$1\"", "sh"]);
        target.arg(&marker);
        assert!(run(target, LIMITS, None).is_err());
        assert!(
            !marker.exists(),
            "the target ran without safe group signaling"
        );
        return;
    }
    let dir = tempfile::tempdir().expect("create temp dir");
    let helper = dir.path().join("deny_group_signal");
    compile(
        "tests/fixtures/native/process/deny-group-signal.c",
        &helper,
        false,
    );
    let output = Command::new(helper)
        .arg(std::env::current_exe().expect("locate test executable"))
        .args([
            "--exact",
            "process_pidfd::unavailable_group_signal_refuses_target",
            "--nocapture",
        ])
        .env("WL_NO_GROUP_SIGNAL_ROOT", dir.path())
        .output()
        .expect("run command");
    assert_success(&output);
}

#[test]
fn one_shot_commands_release_callbacks_and_fds() {
    let _: fn(Command, Limits, Option<&[u8]>) -> std::io::Result<witnesslane::process::Result> =
        run;
    if let Some(root) = std::env::var_os("WL_ONE_SHOT_ROOT") {
        let marker = Path::new(&root).join("callbacks");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&marker)
            .expect("open file");
        let marker_fd = file.as_raw_fd();
        let before = fs::read_dir("/proc/self/fd")
            .expect("read directory")
            .count();
        for _ in 0..24 {
            let mut command = Command::new("true");
            // SAFETY: each callback writes one byte to the inherited test file
            unsafe {
                command.pre_exec(move || {
                    let byte = b'x';
                    if nix::libc::write(marker_fd, (&raw const byte).cast(), 1) != 1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            assert_eq!(
                run(command, LIMITS, None)
                    .expect("operation should succeed")
                    .termination,
                Termination::Exited(0)
            );
        }
        let after = fs::read_dir("/proc/self/fd")
            .expect("read directory")
            .count();
        assert_eq!(after, before, "one-shot commands leaked descriptors");
        assert_eq!(fs::read(marker).expect("read file"), vec![b'x'; 24]);
        return;
    }
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut command = Command::new(std::env::current_exe().expect("locate test executable"));
    command
        .args([
            "--exact",
            "process_pidfd::one_shot_commands_release_callbacks_and_fds",
            "--nocapture",
        ])
        .env("WL_ONE_SHOT_ROOT", dir.path());
    assert_success(&output_with_deadline(&mut command, Duration::from_secs(10)));
}

#[test]
fn preserves_environment_and_pre_exec() {
    let mut marker = tempfile::tempfile().expect("operation should succeed");
    let marker_fd = marker.as_raw_fd();
    let mut target = Command::new("/usr/bin/env");
    target.env_clear().env("WL_ONLY", "expected");
    // SAFETY: the callback only performs a one-byte write to the inherited file
    unsafe {
        target.pre_exec(move || {
            let byte = b'x';
            if nix::libc::write(marker_fd, (&raw const byte).cast(), 1) != 1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let output = run(target, LIMITS, None).expect("operation should succeed");
    assert_eq!(output.termination, Termination::Exited(0));
    assert_eq!(output.stdout, b"WL_ONLY=expected\n");
    marker
        .seek(SeekFrom::Start(0))
        .expect("operation should succeed");
    let mut seen = Vec::new();
    marker.read_to_end(&mut seen).expect("read bytes");
    assert_eq!(seen, b"x");
}

#[test]
fn exec_failures_close_handoff_fds() {
    if let Some(root) = std::env::var_os("WL_EXEC_FAILURE_ROOT") {
        let root = Path::new(&root);
        let denied = root.join("denied");
        fs::write(&denied, b"#!/bin/sh\nexit 0\n").expect("write file");
        fs::set_permissions(&denied, fs::Permissions::from_mode(0o600)).expect("set permissions");
        let before = fs::read_dir("/proc/self/fd")
            .expect("read directory")
            .count();
        for _ in 0..12 {
            let missing = run(Command::new(root.join("missing")), LIMITS, None)
                .expect_err("operation should fail");
            assert_eq!(missing.kind(), std::io::ErrorKind::NotFound);
            let forbidden =
                run(Command::new(&denied), LIMITS, None).expect_err("operation should fail");
            assert_eq!(forbidden.kind(), std::io::ErrorKind::PermissionDenied);
        }
        let after = fs::read_dir("/proc/self/fd")
            .expect("read directory")
            .count();
        assert_eq!(after, before, "failed exec leaked descriptors");
        return;
    }
    let dir = tempfile::tempdir().expect("create temp dir");
    let output = Command::new(std::env::current_exe().expect("locate test executable"))
        .args([
            "--exact",
            "process_pidfd::exec_failures_close_handoff_fds",
            "--nocapture",
        ])
        .env("WL_EXEC_FAILURE_ROOT", dir.path())
        .output()
        .expect("run command");
    assert_success(&output);
}

#[test]
fn ordinary_process_with_small_fd_limit() {
    if std::env::var_os("WL_SMALL_FD_LIMIT").is_some() {
        let mut limit = nix::libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        assert_eq!(
            // SAFETY: limit is valid writable storage for the returned limit
            unsafe { nix::libc::getrlimit(nix::libc::RLIMIT_NOFILE, &raw mut limit) },
            0
        );
        limit.rlim_cur = limit.rlim_max.min(64);
        assert_eq!(
            // SAFETY: limit remains initialized and is borrowed for this call
            unsafe { nix::libc::setrlimit(nix::libc::RLIMIT_NOFILE, &raw const limit) },
            0
        );
        let output = run(Command::new("true"), LIMITS, None).expect("operation should succeed");
        assert_eq!(output.termination, Termination::Exited(0));
        return;
    }
    let output = Command::new(std::env::current_exe().expect("locate test executable"))
        .args([
            "--exact",
            "process_pidfd::ordinary_process_with_small_fd_limit",
            "--nocapture",
        ])
        .env("WL_SMALL_FD_LIMIT", "1")
        .output()
        .expect("run command");
    assert_success(&output);
}
