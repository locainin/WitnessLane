// What: Checks committed suffixes when collection is delayed after target exit (retains final channel suffix).
// Why: Verifies the Rust CLI/runtime contract for committed suffixes when collection is delayed after target exit against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use std::fs;
use std::process::Command;
use std::time::Duration;

use crate::event_archive::{ArchiveBudget, EventArchive};
use crate::process::{ArchiveCapture, Limits, Termination, run_recorded_with_archive};

const SLOW_DRAIN_C: &str = r#"#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

ssize_t pread64(int fd, void *buffer, size_t count, off64_t offset) {
    static ssize_t (*real_pread)(int, void *, size_t, off64_t);
    static int delayed;
    if (real_pread == NULL) {
        *(void **)(&real_pread) = dlsym(RTLD_NEXT, "pread64");
    }
    if (!delayed && offset == 64 + 64 * 1032 && count >= 1032) {
        delayed = 1;
        struct timespec delay = { .tv_sec = 0, .tv_nsec = 350000000 };
        while (nanosleep(&delay, &delay) < 0 && errno == EINTR) {}
        const char message[] = "slow shared read completed\n";
        (void)write(STDERR_FILENO, message, sizeof(message) - 1);
    }
    return real_pread(fd, buffer, count, offset);
}
"#;

const FINAL_DRAIN_PY: &str = r#"import os, signal, struct, time
_, event_fd, native_fd = os.environ["WL_OBSERVER_TRANSPORT"].split(":")
event_fd, native_fd = int(event_fd), int(native_fd)
collector, target = os.getppid(), os.getpid()
if os.fork() == 0:
    os.setsid()
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        try:
            with open(f"/proc/{target}/stat", encoding="ascii") as status:
                if status.read().split(") ", 1)[1].startswith("Z"):
                    break
        except FileNotFoundError:
            break
        time.sleep(0.001)
    os.kill(collector, signal.SIGCONT)
    os._exit(0)
os.kill(collector, signal.SIGSTOP)
records = [b'{"kind":"value","site":"prefix"}\n'] * 129
records.append(b'{"kind":"check","site":"suffix","tid":"1","seq":"2","ns":"2","scope":"0","parent":"0","value":"0","extra":"1","observationOrder":"2"}\n')
for index, record in enumerate(records):
    os.pwrite(event_fd, struct.pack("<II", 1, len(record)) + record, 64 + index * 1032)
os.pwrite(event_fd, struct.pack("<I", len(records)), 32)
os.pwrite(event_fd, struct.pack("<I", 1), 40)
os.pwrite(native_fd, struct.pack("<I", 1), 40)
os._exit(0)
"#;

#[test]
fn retains_final_channel_suffix() {
    if std::env::var_os("WL_TEST_SLOW_COLLECTOR").is_none() {
        let work = tempfile::tempdir().expect("create temp dir");
        let source = work.path().join("slow-drain.c");
        fs::write(&source, SLOW_DRAIN_C).expect("write file");
        let library = work.path().join("delay.so");
        let built = Command::new("cc")
            .args(["-shared", "-fPIC", "-Wall", "-Wextra", "-Werror"])
            .arg(&source)
            .args(["-ldl", "-o"])
            .arg(&library)
            .output()
            .expect("run command");
        assert!(
            built.status.success(),
            "{}",
            String::from_utf8_lossy(&built.stderr)
        );
        let child = Command::new(std::env::current_exe().expect("locate test executable"))
            .args([
                "--exact",
                "final_drain::retains_final_channel_suffix",
                "--nocapture",
            ])
            .env("WL_TEST_SLOW_COLLECTOR", "1")
            .env("LD_PRELOAD", &library)
            .output()
            .expect("run command");
        assert!(
            child.status.success(),
            "stdout={} stderr={}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
        assert!(String::from_utf8_lossy(&child.stderr).contains("slow shared read completed"));
        return;
    }

    let work = tempfile::tempdir().expect("create temp dir");
    let run = work.path().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&run).expect("create directory");
    let archive = EventArchive::create(
        work.path(),
        &run,
        65536,
        ArchiveBudget {
            aggregate_bytes: 65536,
            reserve_bytes: 0,
        },
    )
    .expect("create file");
    let mut spool = archive.stream(65536).expect("open archive stream");
    let mut command = Command::new("python3");
    command.args(["-c", FINAL_DRAIN_PY]);
    command.env_remove("LD_PRELOAD");
    let output = run_recorded_with_archive(
        command,
        Limits {
            deadline: Duration::from_secs(5),
            output_bytes: 4096,
        },
        65536,
        4096,
        ArchiveCapture {
            spool: Some(&mut spool),
            limit: 65536,
        },
        None,
        || {},
    )
    .expect("run recorded target");
    let pending = spool.finish().expect("finish stream");
    assert_eq!(output.termination, Termination::Exited(0));
    assert!(!output.truncated.raw());
    assert!(!output.truncated.failed_checks());
    assert!(!pending.receipt().truncated);
    let raw = String::from_utf8(output.raw).expect("decode UTF-8");
    assert_eq!(raw.lines().count(), 130);
    assert!(raw.contains("\"site\":\"suffix\""));
    assert!(
        String::from_utf8(output.failed_checks)
            .expect("decode UTF-8")
            .contains("\"site\":\"suffix\"")
    );
    let published = pending.publish().expect("publish archive");
    fs::write(run.join("manifest.json"), b"{}").expect("write file");
    assert_eq!(
        fs::read(published.commit().expect("commit archive")).expect("read file"),
        raw.as_bytes()
    );
}
