// Tests the CLI process supervisor
// Exercises output bounds, deadlines and descendant cleanup
// Checks captured event and native evidence channels

use std::fs;
use std::process::Command;
use std::thread;
use std::time::Duration;
use std::time::Instant;

use crate::process::{Limits, Termination, run, run_recorder_fixture as run_recorded};

const fn limits() -> Limits {
    Limits {
        deadline: Duration::from_secs(2),
        output_bytes: 32,
    }
}

#[test]
fn bounds_captured_output() {
    let mut command = Command::new("sh");
    command.args(["-c", "printf 1234567890; printf failed >&2; exit 7"]);
    let result = run(command, limits(), None).expect("operation should succeed");

    assert_eq!(result.termination, Termination::Exited(7));
    assert_eq!(result.stdout, b"1234567890");
    assert_eq!(result.stderr, b"failed");
    assert!(!result.truncated.stdout());
}

#[test]
fn reports_termination_signal() {
    let mut command = Command::new("sh");
    command.args(["-c", "kill -TERM $$"]);
    let result = run(command, limits(), None).expect("operation should succeed");

    assert_eq!(
        result.termination,
        Termination::Signaled(nix::libc::SIGTERM)
    );
}

#[test]
fn reports_truncated_prefix() {
    let mut command = Command::new("sh");
    command.args(["-c", "printf 1234567890123456789012345678901234567890"]);
    let result = run(command, limits(), None).expect("operation should succeed");

    assert_eq!(result.stdout.len(), 32);
    assert!(result.truncated.stdout());
    assert_eq!(result.termination, Termination::Exited(0));
}

#[test]
fn bounds_stderr_separately() {
    let mut command = Command::new("sh");
    command.args(["-c", "printf 'stdout data'; printf 'stderr data' >&2"]);
    let result = crate::process::run_with_stderr_limit(command, limits(), 4)
        .expect("operation should succeed");
    assert_eq!(result.stdout, b"stdout data");
    assert!(!result.truncated.stdout());
    assert_eq!(result.stderr, b"stde");
    assert!(result.truncated.stderr());
}

#[test]
fn distinguishes_deadline_from_exit() {
    let mut command = Command::new("sh");
    command.args(["-c", "sleep 3"]);
    let result = run(
        command,
        Limits {
            deadline: Duration::from_millis(100),
            ..limits()
        },
        None,
    )
    .expect("operation should succeed");

    assert_eq!(result.termination, Termination::Deadline);
    assert!(result.elapsed < Duration::from_secs(2));
}

#[test]
fn forwards_exact_standard_input() {
    let command = Command::new("cat");
    let result =
        run(command, limits(), Some("café 🦀".as_bytes())).expect("operation should succeed");

    assert_eq!(result.stdout, "café 🦀".as_bytes());
    assert_eq!(result.termination, Termination::Exited(0));
}

#[test]
fn captures_both_recording_channels() {
    let mut command = Command::new("sh");
    command.args(["-c", "printf event >&3; printf native >&4"]);
    let result = run_recorded(command, limits(), 32, 32).expect("run recorded target");

    assert_eq!(result.termination, Termination::Exited(0));
    assert_eq!(result.raw, b"event");
    assert_eq!(result.native, b"native");
    assert!(!result.truncated.stdout());
    assert!(!result.truncated.stderr());
    assert!(!result.truncated.raw());
}

#[test]
fn reaps_child_descendants() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let path = directory.path().join("pid");
    let mut command = Command::new("sh");
    command
        .args(["-c", "sleep 30 & echo $! > \"$1\"", "sh"])
        .arg(&path);
    let result = run(command, limits(), None).expect("operation should succeed");
    assert_eq!(result.termination, Termination::Exited(0));
    let pid = fs::read_to_string(path).expect("read file as UTF-8");
    let status = format!("/proc/{}/status", pid.trim());
    let started = Instant::now();
    while let Ok(value) = fs::read_to_string(&status) {
        if value
            .lines()
            .any(|line| line.starts_with("State:") && line.contains('Z'))
        {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "descendant remained active"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn retains_late_check() {
    let failed = concat!(
        r#"{"kind":"check","site":"g-c-check-9","pid":"17","tid":"1","seq":"2","ns":"2","scope":"0","parent":"0","value":"0","extra":"1","observationOrder":"2"}"#,
        "\n",
    );
    let mut command = Command::new("sh");
    command.args([
        "-c",
        "printf '%0700d\\n' 0 >&3; printf '%s' \"$1\" >&3; printf '%s' \"$2\" >&3",
        "fixture",
        &failed[..45],
        &failed[45..],
    ]);
    let result = run_recorded(command, limits(), 32, 32).expect("run recorded target");

    assert_eq!(result.termination, Termination::Exited(0));
    assert!(result.truncated.raw());
    assert_eq!(result.failed_checks, failed.as_bytes());
    assert!(!result.truncated.failed_checks());
}

#[test]
fn prioritizes_late_failure() {
    let check = |seq: u32| {
        format!(
            "{{\"kind\":\"check\",\"site\":\"check-{seq}\",\"tid\":\"1\",\"seq\":\"{seq}\",\"ns\":\"2\",\"scope\":\"0\",\"parent\":\"0\",\"value\":\"0\",\"extra\":\"1\",\"observationOrder\":\"{seq}\"}}\n"
        )
    };
    let prefix = (1..=64).map(check).collect::<String>();
    let later = check(65);
    let mut command = Command::new("sh");
    command.args([
        "-c",
        "printf '%s' \"$1\" >&3; printf '%s' \"$2\" >&3",
        "sh",
        &prefix,
        &later,
    ]);

    let result = run_recorded(command, limits(), prefix.len(), 32).expect("run recorded target");
    assert!(result.truncated.raw());
    assert!(result.truncated.failed_checks());
    let retained = String::from_utf8(result.failed_checks).expect("decode UTF-8");
    assert_eq!(retained.lines().count(), 64);
    assert!(retained.contains("\"site\":\"check-1\""));
    assert!(retained.contains("\"site\":\"check-65\""));
    assert!(!retained.contains("\"site\":\"check-64\""));
}

#[test]
fn skips_malformed_check() {
    let malformed = "{\"kind\":\"check\",\"value\":\"0\",\"extra\":\"1\"}\n";
    let valid = concat!(
        r#"{"kind":"check","site":"g-c-check-9","tid":"1","seq":"2","ns":"2","scope":"0","parent":"0","value":"0","extra":"1","observationOrder":"2"}"#,
        "\n",
    );
    let mut command = Command::new("sh");
    command.args([
        "-c",
        "printf '%s' \"$1\" >&3; printf '%s' \"$2\" >&3",
        "sh",
        malformed,
        valid,
    ]);

    let result = run_recorded(command, limits(), 1, 32).expect("run recorded target");
    assert!(result.truncated.failed_checks());
    assert_eq!(result.failed_checks, valid.as_bytes());
}
