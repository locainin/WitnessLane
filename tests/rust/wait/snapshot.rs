// What: Exercises the local supervisor's wait sampling outcomes (keeps opened proc directory after path replacement, rejects exited pidfd before stop, rejects exit during final proc read).
// Why: Verifies the Rust CLI/runtime contract for the local supervisor's wait sampling outcomes against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use crate::wait_snapshot;

use serde_json::{Value, json};
use wait_snapshot::WaitSamplingFailure::SampleFailed;
use wait_snapshot::ranges;
use wait_snapshot::readings::{Task, stable_words};

use std::fs::{self, File};
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

struct Target(Child);

impl Drop for Target {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wait_for_channel(pid: u32, expected: &str) {
    let started = Instant::now();
    loop {
        let channel =
            std::fs::read_to_string(format!("/proc/{pid}/wchan")).expect("read file as UTF-8");
        if channel.contains(expected) {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "target did not reach {expected}: {channel}"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn journal(pid: u32) -> File {
    let mut file = tempfile::tempfile().expect("operation should succeed");
    writeln!(file, "{{\"pid\":\"{pid}\",\"kind\":\"thread-start\"}}")
        .expect("operation should succeed");
    file
}

fn pidfd(child: &Child) -> OwnedFd {
    // SAFETY: each fixture keeps its child unreaped while opening this descriptor
    let raw = unsafe { nix::libc::syscall(nix::libc::SYS_pidfd_open, child.id(), 0) };
    assert!(raw >= 0, "open fixture pidfd");
    // SAFETY: pidfd_open returned a new descriptor
    unsafe { OwnedFd::from_raw_fd(i32::try_from(raw).expect("convert value")) }
}

fn signal(fd: &OwnedFd, number: i32) -> std::io::Result<()> {
    // SAFETY: the descriptor pins this fixture and the kernel validates the signal
    let result = unsafe {
        nix::libc::syscall(
            nix::libc::SYS_pidfd_send_signal,
            fd.as_raw_fd(),
            number,
            std::ptr::null::<nix::libc::siginfo_t>(),
            0,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

fn snapshot(child: &Child, journal: &File) -> wait_snapshot::WaitSample {
    let fd = pidfd(child);
    wait_snapshot::at_deadline(child, &fd, journal, || signal(&fd, nix::libc::SIGSTOP))
}

fn failure(child: &Child, journal: &File) -> String {
    let failure = snapshot(child, journal).expect_err("operation should fail");
    serde_json::to_value(failure)
        .expect("serialize JSON value")
        .as_str()
        .expect("expected JSON string")
        .to_owned()
}

fn fake_task(root: &Path, pid: u32, state: char, word: u32) -> PathBuf {
    let task = root
        .join(pid.to_string())
        .join("task")
        .join(pid.to_string());
    fs::create_dir_all(&task).expect("create directories");
    fs::write(task.join("stat"), format!("{pid} (fixture) {state}")).expect("write file");
    fs::write(task.join("children"), "").expect("write file");
    fs::write(task.join("wchan"), "futex_wait").expect("write file");
    fs::write(task.join("syscall"), "202 0x1000").expect("write file");
    File::create(task.join("mem"))
        .expect("create file")
        .write_all_at(&word.to_ne_bytes(), 0x1000)
        .expect("write bytes at offset");
    task
}

fn fake_journal(pid: u32) -> Vec<u8> {
    format!(
        "{}\n",
        json!({"pid":pid.to_string(),"kind":"lock-created",
        "lockId":"1","address":"4096","size":"4","status":"0","mode":"rust-std-mutex"})
    )
    .into_bytes()
}

#[test]
fn keeps_opened_proc_directory_after_path_replacement() {
    let scratch = tempfile::tempdir().expect("create temp dir");
    let root = scratch.path().join("proc");
    let replacement_root = scratch.path().join("replacement");
    let target = Target(
        Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn child process"),
    );
    let pid = target.0.id();
    let fd = pidfd(&target.0);
    let task = fake_task(&root, pid, 'S', 11);
    fake_task(&replacement_root, pid, 'T', 22);
    let record = fake_journal(pid);

    let result = wait_snapshot::at_deadline_with_root(
        &target.0,
        &fd,
        &root,
        |stopped| {
            if stopped {
                fs::rename(root.join(pid.to_string()), scratch.path().join("original"))?;
                fs::rename(
                    replacement_root.join(pid.to_string()),
                    root.join(pid.to_string()),
                )?;
            }
            Ok((record.clone(), false))
        },
        || fs::write(task.join("stat"), format!("{pid} (fixture) T")),
    )
    .expect("join worker thread");
    let sample: serde_json::Value = serde_json::from_str(&result).expect("parse JSON");
    assert_eq!(sample["futexWords"][0]["word"], 11);
}

#[test]
fn rejects_exited_pidfd_before_stop() {
    let scratch = tempfile::tempdir().expect("create temp dir");
    let root = scratch.path().join("proc");
    let mut target = Target(
        Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn child process"),
    );
    let pid = target.0.id();
    let fd = pidfd(&target.0);
    let task = fake_task(&root, pid, 'S', 11);
    let record = fake_journal(pid);
    target.0.kill().expect("send signal");
    target.0.wait().expect("wait for child process");
    let mut stopped = false;

    let result = wait_snapshot::at_deadline_with_root(
        &target.0,
        &fd,
        &root,
        |_| Ok((record.clone(), false)),
        || {
            stopped = true;
            fs::write(task.join("stat"), format!("{pid} (fixture) T"))
        },
    );
    assert!(
        matches!(result, Err(SampleFailed)),
        "exited process was sampled: {result:?}"
    );
    assert!(!stopped, "sampling continued after the process exited");
}

#[test]
fn distinguishes_empty_journal_and_no_sleeper() {
    let target = Target(
        Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn child process"),
    );
    wait_for_channel(target.0.id(), "nanosleep");
    assert_eq!(
        failure(&target.0, &tempfile::tempfile().expect("spawn process")),
        "no-mutex-records"
    );
    assert_eq!(
        failure(&target.0, &journal(target.0.id())),
        "no-futex-sleeper"
    );
}

fn stopped(wchan: &str) -> Task {
    Task {
        pid: 10,
        tid: 11,
        state: 'T',
        wchan: wchan.to_owned(),
        syscall: "202 0x1000 0x89 0x2 0x0 0x0 0xffffffff 0x8 0x9".to_owned(),
    }
}

#[test]
fn resamples_settled_wait_channel() {
    let mut samples = 0;
    let (tasks, words) = stable_words(vec![stopped("0")], |tasks| {
        samples += 1;
        assert_eq!(
            tasks[0].wchan,
            if samples == 1 { "0" } else { "do_signal_stop" }
        );
        Ok((vec![stopped("do_signal_stop")], vec![json!(samples)]))
    })
    .expect("operation should succeed");
    assert_eq!(samples, 2);
    assert_eq!(tasks, vec![stopped("do_signal_stop")]);
    assert_eq!(words, vec![json!(2)]);
}

#[test]
fn rejects_changed_frozen_evidence() {
    for (initial, changed) in [
        ("0", vec![]),
        (
            "0",
            vec![Task {
                syscall: "running".into(),
                ..stopped("do_signal_stop")
            }],
        ),
        (
            "0",
            vec![Task {
                state: 'S',
                ..stopped("do_signal_stop")
            }],
        ),
        (
            "0",
            vec![Task {
                tid: 12,
                ..stopped("do_signal_stop")
            }],
        ),
        ("named", vec![stopped("different")]),
    ] {
        let mut changes = Some(changed);
        let result = stable_words(vec![stopped(initial)], |_| {
            Ok((
                changes.take().expect("unexpected second read"),
                vec![json!(1)],
            ))
        });
        assert!(matches!(result, Err(SampleFailed)));
    }
    let mut samples = [vec![stopped("do_signal_stop")], vec![stopped("0")]].into_iter();
    let result = stable_words(vec![stopped("0")], |_| {
        Ok((samples.next().expect("next item"), vec![json!(1)]))
    });
    assert!(matches!(result, Err(SampleFailed)));
}

fn range_created(id: u64, address: u64, size: u64, mode: &str) -> Value {
    json!({"pid":"100","kind":"lock-created","lockId":id.to_string(),"address":address.to_string(),
        "size":size.to_string(),"status":"0","mode":mode})
}

fn range_retired(item: &Value) -> Value {
    json!({"pid":"100","kind":"lock-destroyed","lockId":item["lockId"],"address":item["address"],
        "size":item["size"],"status":"0"})
}

fn range_journal(rows: &[Value]) -> String {
    use std::fmt::Write as _;
    rows.iter().fold(String::new(), |mut out, row| {
        let _ = writeln!(out, "{row}");
        out
    })
}

#[test]
fn accepts_supported_and_reused_ranges() {
    let old = range_created(1, 4096, 40, "pthread-normal");
    let rows = [
        old.clone(),
        range_retired(&old),
        range_created(2, 4096, 40, "pthread-normal"),
        range_created(3, 4136, 4, "rust-std-mutex"),
    ];
    assert_eq!(
        ranges::registered(&range_journal(&rows), 100),
        Some(vec![(4096, 4136), (4136, 4140)])
    );
}

#[test]
fn rejects_invalid_ranges() {
    let valid = range_created(1, 4096, 40, "pthread-normal");
    for item in [
        range_created(1, 8192, 40, "pthread-normal"),
        range_created(2, 4100, 40, "pthread-normal"),
        range_created(2, 8193, 40, "pthread-normal"),
        range_created(2, 8192, 40, "rust-std-mutex"),
        range_created(2, 9_223_372_036_854_775_808, 40, "pthread-normal"),
        json!({"pid":"101","kind":"thread-start"}),
    ] {
        assert_eq!(
            ranges::registered(&range_journal(&[valid.clone(), item]), 100),
            None
        );
    }
    assert_eq!(ranges::registered("{broken\n", 100), None);
    assert_eq!(ranges::registered(&valid.to_string(), 100), None);
}

#[test]
fn limits_live_ranges_only() {
    let mut rows = Vec::new();
    for id in 1..=4096 {
        let old = range_created(id, 4096, 40, "pthread-normal");
        rows.push(old.clone());
        rows.push(range_retired(&old));
    }
    rows.push(range_created(4097, 4096, 40, "pthread-normal"));
    assert_eq!(
        ranges::registered(&range_journal(&rows), 100),
        Some(vec![(4096, 4136)])
    );
    let rows: Vec<_> = (1..=4097)
        .map(|id| range_created(id, 4096 + id * 40, 40, "pthread-normal"))
        .collect();
    assert_eq!(ranges::registered(&range_journal(&rows), 100), None);
}
