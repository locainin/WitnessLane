// What: Tests exercise an observed launch through the actual local capture command (records supervised launch, deadline before preinit has no receipt, replaced executable has no receipt).
// Why: Verifies the Rust CLI/runtime contract for exercise an observed launch through the actual local capture command against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use std::fs;
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

#[test]
#[ignore = "requires the qualified local compiler observer"]
fn records_supervised_launch() {
    let work = tempfile::tempdir().expect("create capture directory");
    let source = work.path().join("source.c");
    fs::write(&source, "int main(void) { return 0; }\n").expect("write source");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg(&source)
        .arg("--no-tsan")
        .env("HOME", work.path())
        .env("TMPDIR", work.path())
        .env("XDG_STATE_HOME", work.path().join("state"))
        .env("XDG_CACHE_HOME", crate::test_cache::shared_test_cache())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .output()
        .expect("run capture");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let path = String::from_utf8(output.stdout).expect("recording path");
    let recording: Value = serde_json::from_slice(&fs::read(path.trim()).expect("read recording"))
        .expect("parse recording");
    assert_eq!(recording["output"]["stdout"], "");
    let receipt = &recording["launchReceipt"];
    assert_eq!(
        receipt["version"], 2,
        "missing supervised launch receipt: {receipt}"
    );
    assert_eq!(receipt["runId"], recording["timeline"]["runId"]);
    assert_eq!(receipt["pid"], recording["timeline"]["process"]["nativeId"]);
    assert_eq!(receipt["executableSha256"], recording["binarySha256"]);
    assert_eq!(receipt["complete"], false);
    assert!(
        !receipt
            .to_string()
            .contains(&work.path().display().to_string())
    );
}

#[test]
#[ignore = "requires the qualified local compiler observer"]
fn deadline_before_preinit_has_no_receipt() {
    let work = tempfile::tempdir().expect("create capture directory");
    let source = work.path().join("source.c");
    fs::write(&source, "__attribute__((constructor)) static void hold(void) { for (;;) {} }\nint main(void) { return 0; }\n")
        .expect("write source");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg(&source)
        .args(["--no-tsan", "--deadline", "1"])
        .env("HOME", work.path())
        .env("TMPDIR", work.path())
        .env("XDG_STATE_HOME", work.path().join("state"))
        .env("XDG_CACHE_HOME", crate::test_cache::shared_test_cache())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .output()
        .expect("run deadline capture");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let path = String::from_utf8(output.stdout).expect("recording path");
    let recording: Value = serde_json::from_slice(&fs::read(path.trim()).expect("read recording"))
        .expect("parse recording");
    assert_eq!(
        recording["timeline"]["supervisor"]["termination"],
        "timeout"
    );
    assert!(
        recording.get("launchReceipt").is_none(),
        "preinit was never reached"
    );
}

struct CaptureChild(Option<Child>);
impl Drop for CaptureChild {
    fn drop(&mut self) {
        if let Some(child) = &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[test]
#[ignore = "requires the qualified local compiler observer"]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end launch-time artifact swap test"
)]
fn replaced_executable_has_no_receipt() {
    let work = tempfile::tempdir().expect("create capture directory");
    let source = work.path().join("source.c");
    fs::write(&source, "volatile int launch_gate;\n__attribute__((constructor)) static void hold(void) { while (!launch_gate) {} }\nint main(void) { return 0; }\n")
        .expect("write source");
    let child = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg(&source)
        .arg("--no-tsan")
        .env("HOME", work.path())
        .env("TMPDIR", work.path())
        .env("XDG_STATE_HOME", work.path().join("state"))
        .env("XDG_CACHE_HOME", crate::test_cache::shared_test_cache())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start capture");
    let mut guard = CaptureChild(Some(child));
    let cli_pid = guard.0.as_ref().expect("capture child").id();
    let end = Instant::now() + Duration::from_secs(30);
    let (target, executable) = loop {
        let children = fs::read_to_string(format!("/proc/{cli_pid}/task/{cli_pid}/children"))
            .unwrap_or_default();
        if let Some(found) = children
            .split_whitespace()
            .filter_map(|value| value.parse::<u32>().ok())
            .find_map(|pid| {
                let path = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
                (path.file_name()?.to_str()? == "compiler-target").then_some((pid, path))
            })
        {
            break found;
        }
        assert!(Instant::now() < end, "target did not start");
        std::thread::sleep(Duration::from_millis(5));
    };
    // SAFETY: pidfd_open returns a new descriptor for the selected process
    let raw = unsafe { nix::libc::syscall(nix::libc::SYS_pidfd_open, target, 0) };
    assert!(raw >= 0, "open target pidfd");
    // SAFETY: the successful syscall returned an owned descriptor
    let pidfd = unsafe { OwnedFd::from_raw_fd(i32::try_from(raw).expect("convert value")) };
    let target_dir = fs::File::open(format!("/proc/{target}")).expect("open target directory");
    let proc_path = format!("/proc/self/fd/{}", target_dir.as_raw_fd());
    assert_eq!(
        fs::read_link(format!("{proc_path}/exe")).expect("check target executable"),
        executable
    );
    let symbols = Command::new("nm")
        .arg("-an")
        .arg(&executable)
        .output()
        .expect("inspect target symbols");
    assert!(
        symbols.status.success(),
        "{}",
        String::from_utf8_lossy(&symbols.stderr)
    );
    let symbols = String::from_utf8(symbols.stdout).expect("symbol output");
    let address = symbols
        .lines()
        .find_map(|line| {
            let parts: Vec<_> = line.split_whitespace().collect();
            (parts.len() == 3 && parts[2] == "launch_gate")
                .then(|| u64::from_str_radix(parts[0], 16).ok())
                .flatten()
        })
        .expect("gate symbol");
    let maps = fs::read_to_string(format!("{proc_path}/maps")).expect("target mappings");
    let base = maps
        .lines()
        .find_map(|line| {
            let fields: Vec<_> = line.split_whitespace().collect();
            if fields.len() < 6 || fields[2] != "00000000" || fields[5] != executable.to_str()? {
                return None;
            }
            u64::from_str_radix(fields[0].split_once('-')?.0, 16).ok()
        })
        .expect("target base");
    let old = executable.with_extension("previous");
    fs::rename(&executable, &old).expect("move mapped artifact");
    fs::copy(&old, &executable).expect("replace artifact with identical bytes");
    let mut fds = [nix::poll::PollFd::new(
        pidfd.as_fd(),
        nix::poll::PollFlags::POLLIN,
    )];
    assert_eq!(
        nix::poll::poll(&mut fds, 0_u8).expect("check target pidfd"),
        0
    );
    let memory = fs::OpenOptions::new()
        .write(true)
        .open(format!("{proc_path}/mem"))
        .expect("open target memory");
    memory
        .write_all_at(&1_u32.to_ne_bytes(), base + address)
        .expect("release constructor");
    let output = guard
        .0
        .take()
        .expect("capture child")
        .wait_with_output()
        .expect("wait for capture");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let path = String::from_utf8(output.stdout).expect("recording path");
    let recording: Value = serde_json::from_slice(&fs::read(path.trim()).expect("read recording"))
        .expect("parse recording");
    assert_eq!(
        recording["timeline"]["supervisor"]["termination"],
        "signaled"
    );
    assert!(
        recording.get("launchReceipt").is_none(),
        "a replaced executable cannot be attested"
    );
}
