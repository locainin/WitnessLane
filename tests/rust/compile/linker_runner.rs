// What: Checks the auditor's bounded child supervision with real subprocesses (bounds output and exit, bounds output files, flood does not block deadline).
// Why: Verifies the Rust CLI/runtime contract for the auditor's bounded child supervision with real subprocesses against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use crate::runner;

use std::fs;
use std::os::fd::{AsFd, FromRawFd};
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

fn shell(script: &str) -> Command {
    let mut command = Command::new("/usr/bin/sh");
    command.args(["-c", script]);
    command
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "test helper takes owned Command builder from shell()"
)]
fn run(command: Command, deadline: Duration, limit: usize) -> std::io::Result<runner::Output> {
    let executable = fs::File::open(command.get_program())?;
    let args: Vec<_> = command.get_args().map(std::ffi::OsStr::to_owned).collect();
    runner::run(&runner::Request {
        executable: &executable,
        arg0: command.get_program(),
        args: &args,
        keep_fds: &[],
        deadline,
        output_limit: limit,
    })
}

fn process_identity(pid: u32) -> Option<(char, u64)> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    parse_identity(&stat)
}

fn parse_identity(stat: &str) -> Option<(char, u64)> {
    let (_, fields) = stat.rsplit_once(") ")?;
    let values: Vec<_> = fields.split_whitespace().collect();
    Some((
        values.first()?.chars().next()?,
        values.get(19)?.parse().ok()?,
    ))
}

fn wait_gone(pid: u32, start: u64, deadline: Instant) -> bool {
    while Instant::now() < deadline {
        match process_identity(pid) {
            None => return true,
            Some((state, observed)) if state == 'Z' || observed != start => return true,
            Some(_) => thread::sleep(Duration::from_millis(10)),
        }
    }
    false
}

#[test]
fn bounds_output_and_exit() {
    let result = run(
        shell("printf 123456789; printf abcdefghi >&2"),
        Duration::from_secs(2),
        4,
    )
    .expect("operation should succeed");
    assert_eq!(result.termination, runner::Termination::Exited(0));
    assert_eq!(result.stdout, b"1234");
    assert_eq!(result.stderr, b"abcd");
    assert!(result.stdout_truncated && result.stderr_truncated);
}

#[test]
fn flood_does_not_block_deadline() {
    let started = Instant::now();
    let result = run(
        shell("exec /usr/bin/yes x"),
        Duration::from_millis(100),
        1024,
    )
    .expect("operation should succeed");
    assert_eq!(result.termination, runner::Termination::Deadline);
    assert_eq!(result.stdout.len(), 1024);
    assert!(result.stdout_truncated);
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn identifies_signal_exit() {
    let result = run(shell("kill -TERM $$"), Duration::from_secs(2), 1024)
        .expect("operation should succeed");
    assert_eq!(result.termination, runner::Termination::Signaled(15));
}

#[test]
fn times_out_and_reaps_group() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let marker = directory.path().join("pid");
    let identity = directory.path().join("identity");
    let started = Instant::now();
    let mut command = Command::new("/usr/bin/sh");
    command
        .args([
            "-c",
            "/usr/bin/sleep 10 & echo $! > \"$1\"; /usr/bin/cat /proc/$!/stat > \"$2\"; wait",
            "sh",
        ])
        .arg(&marker)
        .arg(&identity);
    let result = run(command, Duration::from_millis(800), 1024).expect("operation should succeed");
    assert_eq!(result.termination, runner::Termination::Deadline);
    assert!(started.elapsed() < Duration::from_secs(3));
    let pid: u32 = fs::read_to_string(marker)
        .expect("read file as UTF-8")
        .trim()
        .parse()
        .expect("parse value");
    let (_, start) = parse_identity(&fs::read_to_string(identity).expect("read file as UTF-8"))
        .expect("read file as UTF-8");
    assert!(wait_gone(
        pid,
        start,
        Instant::now() + Duration::from_secs(2)
    ));
}

#[test]
fn retains_only_allowlisted_descriptor() {
    let file = tempfile::tempfile().expect("operation should succeed");
    let descriptor = nix::fcntl::fcntl(&file, nix::fcntl::FcntlArg::F_DUPFD_CLOEXEC(200))
        .expect("inspect file descriptor");
    // SAFETY: fcntl returned a new descriptor and ownership is transferred once
    let allowed = unsafe { fs::File::from_raw_fd(descriptor) };
    let executable = fs::File::open("/usr/bin/sh").expect("open file");
    let args = [
        "-c".into(),
        format!("test -e /proc/self/fd/{descriptor}").into(),
    ];
    let keep = [allowed.as_fd()];
    let request = runner::Request {
        executable: &executable,
        arg0: std::ffi::OsStr::new("/usr/bin/sh"),
        args: &args,
        keep_fds: &keep,
        deadline: Duration::from_secs(2),
        output_limit: 1024,
    };
    assert_eq!(
        runner::run(&request)
            .expect("operation should succeed")
            .termination,
        runner::Termination::Exited(0)
    );
    let duplicate = [allowed.as_fd(), allowed.as_fd()];
    let request = runner::Request {
        executable: &executable,
        arg0: std::ffi::OsStr::new("/usr/bin/sh"),
        args: &args,
        keep_fds: &duplicate,
        deadline: Duration::from_secs(2),
        output_limit: 1024,
    };
    assert!(runner::run(&request).is_err());
}

#[test]
fn executes_pinned_file_after_path_swap() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let path = directory.path().join("tool");
    fs::copy("/usr/bin/true", &path).expect("copy file");
    let executable = fs::File::open(&path).expect("open file");
    fs::remove_file(&path).expect("remove file");
    fs::copy("/usr/bin/false", &path).expect("copy file");
    let request = runner::Request {
        executable: &executable,
        arg0: path.as_os_str(),
        args: &[],
        keep_fds: &[],
        deadline: Duration::from_secs(2),
        output_limit: 1024,
    };
    assert_eq!(
        runner::run(&request)
            .expect("operation should succeed")
            .termination,
        runner::Termination::Exited(0)
    );
}

#[test]
fn forbids_new_privileges() {
    let result = run(
        shell("exec /usr/bin/grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status"),
        Duration::from_secs(2),
        1024,
    )
    .expect("operation should succeed");
    assert_eq!(result.termination, runner::Termination::Exited(0));
}

#[test]
fn rejects_privileged_executable() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let program = directory.path().join("tool");
    fs::copy("/usr/bin/true", &program).expect("copy file");
    for mode in [0o4755, 0o2755] {
        fs::set_permissions(&program, fs::Permissions::from_mode(mode)).expect("set permissions");
        assert!(run(Command::new(&program), Duration::from_secs(2), 1024).is_err());
    }
}
