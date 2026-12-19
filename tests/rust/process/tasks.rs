// Exercise the task history with real child processes and synthetic kernel records
// Missing exits, a second executable, or a new process invalidate single-process coverage

use crate::process::tasks::{Monitor, single_process};
use std::process::Command;
use std::time::{Duration, Instant};

fn event(kind: u32, pid: u32, tid: u32, time: u64) -> Vec<u8> {
    let mut bytes = vec![0; 40];
    bytes[..4].copy_from_slice(&kind.to_ne_bytes());
    bytes[6..8].copy_from_slice(&40_u16.to_ne_bytes());
    bytes[8..12].copy_from_slice(&pid.to_ne_bytes());
    if kind == 3 {
        bytes[4..6].copy_from_slice(&8192_u16.to_ne_bytes());
        bytes[12..16].copy_from_slice(&tid.to_ne_bytes());
    } else {
        bytes[12..16].copy_from_slice(&pid.to_ne_bytes());
        bytes[16..20].copy_from_slice(&tid.to_ne_bytes());
        bytes[20..24].copy_from_slice(&pid.to_ne_bytes());
    }
    bytes[32..].copy_from_slice(&time.to_ne_bytes());
    bytes
}

#[test]
fn rejects_gaps() {
    let exec = event(3, 5, 5, 1);
    let start = event(7, 5, 6, 2);
    let end = event(4, 5, 6, 3);
    let exit = event(4, 5, 5, 4);
    // The kernel publishes to CPU-local rings. Migration can put the exit in an earlier ring
    let first = [&start[..], &exit].concat();
    let second = [&exec[..], &end].concat();
    assert_eq!(single_process(5, &[&first, &second]), Some(vec![5, 6]));
    // Joining a user thread does not guarantee that its kernel exit record precedes the leader
    let late_exit = event(4, 5, 6, 5);
    assert_eq!(
        single_process(5, &[&first, &exec, &late_exit]),
        Some(vec![5, 6])
    );
    assert!(single_process(5, &[&first, &exec]).is_none());
    assert!(single_process(5, &[&first, &second, &late_exit]).is_none());
    for bad in [
        event(7, 8, 8, 2),
        event(2, 5, 5, 2),
        exec.clone(),
        start,
        end,
    ] {
        assert!(single_process(5, &[&exec, &bad, &exit]).is_none());
    }
    assert!(single_process(5, &[&first, &second[..second.len() - 1]]).is_none());
    assert!(single_process(5, &[&exit]).is_none());
    assert!(single_process(5, &[&first, &exec, &event(4, 5, 6, 1)]).is_none());
}

#[test]
#[ignore = "requires Linux per-task perf events and Python"]
fn follows_workers() {
    for (script, expected) in [
        ("pass", Some(1)),
        (
            "from threading import Thread; t=Thread(target=lambda: None); t.start(); t.join()",
            Some(2),
        ),
        (
            "from threading import Barrier, Thread; b=Barrier(8); ts=[Thread(target=b.wait) for _ in range(8)]; [t.start() for t in ts]; [t.join() for t in ts]",
            Some(9),
        ),
        ("import os; os.execl('/bin/true', 'true')", None),
        (
            "import subprocess; subprocess.run(['true'], check=True)",
            None,
        ),
        (
            "from threading import Thread; import subprocess; t=Thread(target=lambda: subprocess.run(['true'], check=True)); t.start(); t.join()",
            None,
        ),
    ] {
        let mut command = Command::new("python3");
        command.args(["-c", script]);
        let start = Instant::now();
        let deadline = Duration::from_secs(4);
        let bootstrap = crate::process::identity::Bootstrap::install(
            &mut command,
            start,
            deadline,
            Monitor::attach,
        )
        .expect("prepare");
        let (mut child, _fd, audit) = bootstrap
            .spawn(&mut command, start, deadline)
            .expect("spawn");
        assert!(child.wait().expect("wait").success());
        assert_eq!(
            audit
                .expect("task observer")
                .finish(child.id())
                .map(|ids| ids.len()),
            expected,
            "{script}"
        );
    }
}
