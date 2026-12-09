// Tests cancellation of a supervised child process
// Starts a bounded child group and interrupts its owner
// Checks the descendants are stopped and reaped

use std::fs;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use witnesslane::process::{Limits, Termination, install_signal_handlers, run};

#[test]
fn interrupt_reaps_child_group() {
    if let Some(ready) = std::env::var_os("WITNESS_TEST_READY") {
        install_signal_handlers().expect("operation should succeed");
        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg("echo $$ > \"$1\"; sleep 30")
            .arg("sh")
            .arg(ready);
        let result = run(
            command,
            Limits {
                deadline: Duration::from_secs(30),
                output_bytes: 1024,
            },
            None,
        )
        .expect("operation should succeed");
        assert_eq!(result.termination, Termination::Canceled);
        return;
    }
    let directory = tempfile::tempdir().expect("create temp dir");
    let ready = directory.path().join("ready");
    let mut child = Command::new(std::env::current_exe().expect("locate test executable"))
        .args(["--exact", "cancellation::interrupt_reaps_child_group"])
        .env("WITNESS_TEST_READY", &ready)
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn child process");
    let start = Instant::now();
    while !ready.exists() && start.elapsed() < Duration::from_secs(5) {
        thread::sleep(Duration::from_millis(10));
    }
    let pid: i32 = fs::read_to_string(&ready)
        .expect("read file as UTF-8")
        .trim()
        .parse()
        .expect("parse value");
    kill(Pid::from_raw(child.id().cast_signed()), Signal::SIGINT).expect("send signal");
    assert!(child.wait().expect("wait for child process").success());
    assert!(kill(Pid::from_raw(pid), None).is_err());
}
