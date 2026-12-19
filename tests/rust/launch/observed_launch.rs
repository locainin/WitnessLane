// What: Exercises observed-launch ELF/vDSO verification, process sessions, and path/inode replacement checks.
// Why: Launch observation must prove that the running executable and vDSO match pre-exec digests without TOCTOU tampering.
// Expected: Matching binaries produce verified receipts; replaced targets, symlinks, foreign PIDs, and dropped channels fail closed.

use crate::{launch_observation, launch_process};

use std::fs::{self, File};
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use launch_observation::{ExpectedObject, ObjectRole};
use nix::fcntl::{FcntlArg, SealFlag, fcntl};
use nix::sys::memfd::{MFdFlags, memfd_create};
use sha2::{Digest, Sha256};

const AUDIT_FD: i32 = 198;
const CONTROL_FD: i32 = 197;
const CAPACITY: u32 = 128;

fn pin_fixture(child: &Child) -> OwnedFd {
    // SAFETY: the fixture is held at the loader handshake and remains unreaped
    let raw = unsafe { nix::libc::syscall(nix::libc::SYS_pidfd_open, child.id(), 0) };
    assert!(raw >= 0, "pin fixture child");
    // SAFETY: pidfd_open returned a new descriptor
    unsafe { OwnedFd::from_raw_fd(i32::try_from(raw).expect("convert value")) }
}

struct Fixture {
    directory: tempfile::TempDir,
    target: PathBuf,
    objects: Vec<ExpectedObject>,
}

fn compile(args: &[&str]) {
    let output = Command::new("clang")
        .args(args)
        .output()
        .expect("run clang");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn object(role: ObjectRole, path: &Path) -> ExpectedObject {
    use std::os::unix::fs::MetadataExt;
    let bytes = fs::read(path).expect("read expected object");
    let metadata = fs::metadata(path).expect("stat expected object");
    ExpectedObject {
        role,
        path: path.to_owned(),
        sha256: format!("{:x}", Sha256::digest(bytes)),
        device: metadata.dev(),
        inode: metadata.ino(),
        required: true,
    }
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().expect("create fixture directory");
        let auditor = directory.path().join("audit.so");
        let target = directory.path().join("target");
        compile(&[
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-fPIC",
            "-shared",
            "-nostdlib",
            "-fno-stack-protector",
            "-DWL_LOADER_AUDIT_FD=198",
            "-DWL_AUDIT_CONTROL_FD=197",
            "tests/fixtures/native/launch/loader-audit/observer.c",
            "-Wl,-z,defs",
            "-o",
            auditor.to_str().expect("audit path"),
        ]);
        let audit_link = format!("-Wl,-audit,{}", auditor.display());
        compile(&[
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "tests/fixtures/native/launch/loader-audit/target.c",
            &audit_link,
            "-ldl",
            "-o",
            target.to_str().expect("target path"),
        ]);
        let output = Command::new("ldd")
            .arg(&target)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C")
            .output()
            .expect("inspect target dependencies");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let listing = String::from_utf8(output.stdout).expect("dependency listing");
        let mut objects = vec![
            object(ObjectRole::Executable, &target),
            object(ObjectRole::Auditor, &auditor),
        ];
        for line in listing.lines() {
            let words: Vec<_> = line.split_whitespace().collect();
            if words.first().is_some_and(|word| word.starts_with('/')) {
                objects.push(object(ObjectRole::Interpreter, Path::new(words[0])));
            } else if words.len() >= 3 && words[1] == "=>" && words[2].starts_with('/') {
                objects.push(object(ObjectRole::Shared, Path::new(words[2])));
            }
        }
        assert!(
            objects
                .iter()
                .any(|item| item.role == ObjectRole::Interpreter),
            "missing interpreter: {listing}"
        );
        assert!(
            objects.iter().any(|item| item.role == ObjectRole::Shared),
            "missing shared object: {listing}"
        );
        Self {
            directory,
            target,
            objects,
        }
    }

    fn spawn(&self, slots: u32) -> Run {
        self.spawn_with(slots, "WL_TEST_IDENTITY")
    }

    fn spawn_with(&self, slots: u32, mode: &str) -> Run {
        let fd = memfd_create(
            "loader-audit-test",
            MFdFlags::MFD_CLOEXEC | MFdFlags::MFD_ALLOW_SEALING,
        )
        .expect("create channel");
        let channel = File::from(fd);
        channel
            .set_len(64 + u64::from(slots) * 512)
            .expect("size channel");
        let mut header = [0_u8; 64];
        header[0..8].copy_from_slice(&0x3154_5541_4c57_u64.to_le_bytes());
        header[8..12].copy_from_slice(&1_u32.to_le_bytes());
        header[12..16].copy_from_slice(&512_u32.to_le_bytes());
        header[16..20].copy_from_slice(&slots.to_le_bytes());
        std::os::unix::fs::FileExt::write_all_at(&channel, &header, 0).expect("initialize channel");
        fcntl(
            &channel,
            FcntlArg::F_ADD_SEALS(
                SealFlag::F_SEAL_GROW | SealFlag::F_SEAL_SHRINK | SealFlag::F_SEAL_SEAL,
            ),
        )
        .expect("seal channel");
        let (control, child_control) = UnixStream::pair().expect("create control");
        let duplicate = |fd: i32| {
            // SAFETY: fcntl creates a new owned descriptor or reports an error
            let raw = unsafe { nix::libc::fcntl(fd, nix::libc::F_DUPFD_CLOEXEC, 200) };
            assert!(raw >= 0, "duplicate test descriptor");
            // SAFETY: the successful fcntl returned a new descriptor
            unsafe { OwnedFd::from_raw_fd(raw) }
        };
        let audit_fd = duplicate(channel.as_raw_fd());
        let control_fd = duplicate(child_control.as_raw_fd());
        let audit_raw = audit_fd.as_raw_fd();
        let control_raw = control_fd.as_raw_fd();
        let mut command = Command::new(&self.target);
        command
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C")
            .env(mode, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        // SAFETY: the child performs only dup2 calls before exec
        unsafe {
            command.pre_exec(move || {
                if nix::libc::dup2(audit_raw, AUDIT_FD) < 0
                    || nix::libc::dup2(control_raw, CONTROL_FD) < 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn().expect("spawn audited target");
        drop(child_control);
        Run {
            child,
            channel,
            control,
        }
    }
}

struct Run {
    child: Child,
    channel: File,
    control: UnixStream,
}
impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn self_vdso_sha256() -> String {
    use std::os::unix::fs::FileExt;
    let maps = fs::read_to_string("/proc/self/maps").expect("read own maps");
    let mapping = maps
        .lines()
        .find(|line| line.ends_with("[vdso]"))
        .expect("own vDSO");
    let range = mapping.split_whitespace().next().expect("vDSO range");
    let (start, end) = range.split_once('-').expect("vDSO range bounds");
    let start = u64::from_str_radix(start, 16).expect("vDSO start");
    let end = u64::from_str_radix(end, 16).expect("vDSO end");
    let mut bytes = vec![0; usize::try_from(end - start).expect("vDSO length")];
    File::open("/proc/self/mem")
        .expect("open own memory")
        .read_exact_at(&mut bytes, start)
        .expect("read own vDSO");
    format!("{:x}", Sha256::digest(bytes))
}

fn wait_preinit(channel: &File) {
    use std::os::unix::fs::FileExt;
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let mut header = [0; 64];
        channel
            .read_exact_at(&mut header, 0)
            .expect("read audit header");
        let count = u64::from_le_bytes(header[24..32].try_into().expect("audit count"));
        let capacity = u32::from_le_bytes(header[16..20].try_into().expect("audit capacity"));
        for index in 0..count.min(u64::from(capacity)) {
            let mut kind = [0; 4];
            channel
                .read_exact_at(&mut kind, 64 + index * 512 + 32)
                .expect("read audit event");
            if u32::from_le_bytes(kind) == 4 {
                return;
            }
        }
        assert!(Instant::now() < deadline, "preinit was not reached");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn snapshot(
    run: &mut Run,
    objects: &[ExpectedObject],
    vdso: &str,
) -> std::io::Result<launch_observation::Observation> {
    let result = observe(
        &run.child,
        &mut run.control,
        &run.channel,
        *uuid::Uuid::new_v4().as_bytes(),
        objects,
        vdso,
        Instant::now() + Duration::from_secs(5),
    );
    if result.is_err() {
        // The test owns the unreaped private process group
        // SAFETY: its group ID remains reserved by the owned child
        unsafe {
            nix::libc::kill(-(run.child.id().cast_signed()), nix::libc::SIGKILL);
        }
    }
    result
}

fn observe(
    child: &Child,
    control: &mut UnixStream,
    audit_file: &File,
    run_id: [u8; 16],
    expected: &[ExpectedObject],
    vdso_sha: &str,
    deadline: Instant,
) -> std::io::Result<launch_observation::Observation> {
    let pidfd = pin_fixture(child);
    let subject = launch_observation::Subject::from_pinned(child.id(), &pidfd)?;
    launch_observation::observe_subject(
        subject, control, audit_file, run_id, expected, vdso_sha, deadline,
    )
}

#[test]
fn observes_original_executable_and_vdso() {
    let fixture = Fixture::new();
    let mut run = fixture.spawn(CAPACITY);
    let run_id = *uuid::Uuid::new_v4().as_bytes();
    assert_eq!(
        launch_observation::baseline().expect("trusted vDSO baseline"),
        self_vdso_sha256()
    );
    let observation = observe(
        &run.child,
        &mut run.control,
        &run.channel,
        run_id,
        &fixture.objects,
        &self_vdso_sha256(),
        Instant::now() + Duration::from_secs(5),
    )
    .expect("observe real audited target");
    assert_eq!(observation.pid, run.child.id());
    assert_eq!(observation.run_id, run_id);
    assert_eq!(observation.executable_sha256, fixture.objects[0].sha256);
    assert_eq!(observation.vdso.sha256.len(), 64);
    assert_ne!(observation.vdso.kernel, "");
    assert!(observation.tasks.contains(&run.child.id()));
    let component = observation
        .components
        .iter()
        .find(|component| component.path == fixture.target)
        .expect("recorded target component");
    assert_eq!(component.device, fixture.objects[0].device);
    assert_eq!(component.inode, fixture.objects[0].inode);
    assert_eq!(component.mode & nix::libc::S_IFMT, nix::libc::S_IFREG);
    let status = run.child.wait().expect("wait for target");
    assert!(status.success());
    let mut output = String::new();
    run.child
        .stdout
        .take()
        .expect("target output")
        .read_to_string(&mut output)
        .expect("read target output");
    let path = fixture.target.display();
    assert!(
        output.contains(&format!("argv0={path}\nexecfn={path}\nexe={path}\n")),
        "{output}"
    );
    let receipt = serde_json::to_value(observation.finish().expect("recheck after termination"))
        .expect("serialize receipt");
    assert_eq!(receipt["version"], 2);
    assert_eq!(receipt["runId"], uuid::Uuid::from_bytes(run_id).to_string());
    assert_eq!(receipt["pid"], run.child.id().to_string());
    assert_eq!(receipt["executableSha256"], fixture.objects[0].sha256);
    assert_eq!(receipt["vdso"]["sha256"], self_vdso_sha256());
    assert!(
        receipt["vdso"]["kernel"]
            .as_str()
            .is_some_and(|kernel| !kernel.contains(char::is_whitespace))
    );
    assert_eq!(receipt["complete"], false);
    assert!(
        !receipt
            .to_string()
            .contains(&fixture.directory.path().display().to_string())
    );
}

#[test]
fn process_session_emits_owned_receipt() {
    let fixture = Fixture::new();
    let mut command = Command::new(&fixture.target);
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let run_id = *uuid::Uuid::new_v4().as_bytes();
    let session = launch_process::prepare(&mut command, run_id, fixture.objects)
        .expect("prepare observation");
    // A plain launch must not request per-CPU perf resources without a mixed coverage gap
    assert!(!session.observe_tasks);
    let mut child = command.spawn().expect("spawn target");
    let pidfd = pin_fixture(&child);
    let receiver = session
        .start(&child, &pidfd, Instant::now() + Duration::from_secs(5))
        .expect("start observation");
    let status = child.wait().expect("wait for target");
    assert!(status.success());
    let receipt = receiver
        .recv_timeout(Duration::from_secs(3))
        .expect("receive observation")
        .expect("verified observation");
    let receipt = serde_json::to_value(receipt).expect("serialize observation");
    assert_eq!(receipt["runId"], uuid::Uuid::from_bytes(run_id).to_string());
    assert_eq!(receipt["pid"], child.id().to_string());
    assert_eq!(receipt["complete"], false);
}

#[test]
fn reports_missing_loader_shutdown() {
    let fixture = Fixture::new();
    let mut run = fixture.spawn_with(CAPACITY, "WL_TEST_RAW_EXIT");
    let observation = snapshot(&mut run, &fixture.objects, &self_vdso_sha256())
        .expect("observe startup before immediate exit");
    assert!(run.child.wait().expect("wait for target").success());
    // A successful process exit alone cannot complete the loader history
    let error = observation.finish().expect_err("missing final record");
    assert!(error.to_string().contains("final loader record"), "{error}");
}

#[test]
fn rejects_identical_target_replacement() {
    let fixture = Fixture::new();
    let mut run = fixture.spawn(CAPACITY);
    wait_preinit(&run.channel);
    let old = fixture.directory.path().join("old-target");
    fs::rename(&fixture.target, &old).expect("move running target");
    fs::copy(&old, &fixture.target).expect("replace with identical bytes");
    let error = snapshot(&mut run, &fixture.objects, &self_vdso_sha256())
        .expect_err("replaced inode must be rejected");
    assert!(error.to_string().contains("file identity"), "{error}");
}

#[test]
fn rejects_loss_and_foreign_pid() {
    use std::os::unix::fs::FileExt;
    let fixture = Fixture::new();
    let mut loss = fixture.spawn(1);
    assert!(
        snapshot(&mut loss, &fixture.objects, &self_vdso_sha256()).is_err(),
        "channel loss must fail"
    );
    let mut other = fixture.spawn(CAPACITY);
    wait_preinit(&other.channel);
    other
        .channel
        .write_all_at(&(other.child.id() + 1).to_le_bytes(), 64 + 48)
        .expect("alter event pid");
    assert!(
        snapshot(&mut other, &fixture.objects, &self_vdso_sha256()).is_err(),
        "foreign PID must fail"
    );
}
