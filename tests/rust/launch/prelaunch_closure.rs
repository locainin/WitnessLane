// What: Exercises prelaunch ELF dependency closure, interpreter identity, RPATH/auditor rejection, and trusted-cache checks.
// Why: Prelaunch planning must resolve the full dynamic loader graph before execution so untrusted libraries cannot sneak in.
// Expected: Closed, audited dependency graphs plan cleanly; RPATH, foreign auditors, symlinks, and tampered interpreters are rejected.

use crate::prelaunch;

use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use prelaunch::{Activation, ObjectRole, build};
use sha2::{Digest, Sha256};

fn run(program: &str, args: &[&str]) -> String {
    let output = Command::new(program).args(args).output().expect("run tool");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("tool output")
}

fn path(path: &Path) -> &str {
    path.to_str().expect("test path")
}

fn sha(path: &Path) -> String {
    format!("{:x}", Sha256::digest(fs::read(path).expect("read image")))
}

fn make_cache(entries: &[(&str, &Path)]) -> Vec<u8> {
    let mut bytes = vec![0; 48 + entries.len() * 24];
    bytes[..20].copy_from_slice(b"glibc-ld.so.cache1.1");
    bytes[20..24].copy_from_slice(
        &u32::try_from(entries.len())
            .expect("convert value")
            .to_le_bytes(),
    );
    for (index, (name, value)) in entries.iter().enumerate() {
        let at = 48 + index * 24;
        bytes[at..at + 4].copy_from_slice(&0x303_u32.to_le_bytes());
        let key = u32::try_from(bytes.len()).expect("convert value");
        bytes.extend_from_slice(name.as_bytes());
        bytes.push(0);
        let target = u32::try_from(bytes.len()).expect("convert value");
        bytes.extend_from_slice(path(value).as_bytes());
        bytes.push(0);
        bytes[at + 4..at + 8].copy_from_slice(&key.to_le_bytes());
        bytes[at + 8..at + 12].copy_from_slice(&target.to_le_bytes());
    }
    let string_length =
        u32::try_from(bytes.len() - 48 - entries.len() * 24).expect("convert value");
    bytes[24..28].copy_from_slice(&string_length.to_le_bytes());
    bytes
}

struct Fixture {
    directory: tempfile::TempDir,
    target: PathBuf,
    auditor: PathBuf,
    interpreter: PathBuf,
    middle: PathBuf,
    leaf: PathBuf,
    libc: PathBuf,
    cache: PathBuf,
    preload: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().expect("fixture directory");
        let root = directory.path();
        let auditor = root.join("audit.so");
        fs::write(&auditor, prelaunch::auditor_bytes()).expect("write auditor");
        let leaf_src = root.join("leaf.c");
        let middle_src = root.join("middle.c");
        let main_src = root.join("main.c");
        fs::write(&leaf_src, "int leaf(void) { return 7; }\n").expect("write leaf.c");
        fs::write(
            &middle_src,
            "extern int leaf(void);\nint middle(void) { return leaf(); }\n",
        )
        .expect("write middle.c");
        fs::write(
            &main_src,
            "extern int middle(void);\nint main(void) { return middle() == 7 ? 0 : 1; }\n",
        )
        .expect("write main.c");
        let leaf = root.join("libleaf.so");
        let middle = root.join("libmiddle.so");
        let target = root.join("program");
        run(
            "clang",
            &[
                "-shared",
                "-fPIC",
                "-nostdlib",
                "-Wl,-soname,libleaf.so",
                path(&leaf_src),
                "-o",
                path(&leaf),
            ],
        );
        run(
            "clang",
            &[
                "-shared",
                "-fPIC",
                "-nostdlib",
                "-Wl,-soname,libmiddle.so",
                path(&middle_src),
                "-L",
                path(root),
                "-lleaf",
                "-o",
                path(&middle),
            ],
        );
        let rpath_link = format!("-Wl,-rpath-link,{}", root.display());
        let audit = format!("-Wl,-audit,{}", auditor.display());
        run(
            "clang",
            &[
                path(&main_src),
                "-L",
                path(root),
                "-lmiddle",
                &rpath_link,
                &audit,
                "-o",
                path(&target),
            ],
        );
        let headers = run("readelf", &["-lW", path(&target)]);
        let interpreter = headers
            .lines()
            .find_map(|line| line.split_once("Requesting program interpreter: "))
            .and_then(|(_, value)| value.strip_suffix(']'))
            .map(PathBuf::from)
            .expect("interpreter");
        let libc = fs::canonicalize(run("clang", &["-print-file-name=libc.so.6"]).trim())
            .expect("libc path");
        assert!(libc.is_absolute() && libc.is_file());
        let cache = root.join("ld.so.cache");
        let preload = root.join("ld.so.preload");
        let fixture = Self {
            directory,
            target,
            auditor,
            interpreter,
            middle,
            leaf,
            libc,
            cache,
            preload,
        };
        fixture.write_cache(false);
        fixture
    }

    fn write_cache(&self, duplicate: bool) {
        let mut entries = vec![
            ("libmiddle.so", self.middle.as_path()),
            ("libleaf.so", self.leaf.as_path()),
            ("libc.so.6", self.libc.as_path()),
        ];
        if duplicate {
            entries.push(("libleaf.so", self.middle.as_path()));
        }
        fs::write(&self.cache, make_cache(&entries)).expect("write cache");
    }

    fn plan(&self, environment: &[(OsString, OsString)]) -> std::io::Result<prelaunch::Plan> {
        build(
            &self.target,
            &self.auditor,
            environment,
            &sha(&self.interpreter),
            &self.cache,
            &self.preload,
            Activation::Audited,
        )
    }
}

#[test]
fn resolves_recursive_dependencies() {
    let fixture = Fixture::new();
    let plan = fixture.plan(&[]).expect("plan closure");
    let shared: Vec<_> = plan
        .objects()
        .iter()
        .filter(|object| object.role == ObjectRole::Shared)
        .map(|object| object.soname.as_deref().expect("operation should succeed"))
        .collect();
    assert_eq!(shared, ["libc.so.6", "libleaf.so", "libmiddle.so"]);
    assert_eq!(
        plan.objects()
            .iter()
            .find(|item| item.role == ObjectRole::Executable)
            .expect("find matching item")
            .sha256(),
        sha(&fixture.target)
    );
    assert_eq!(
        plan.objects()
            .iter()
            .find(|item| item.role == ObjectRole::Interpreter)
            .expect("find matching item")
            .sha256(),
        sha(&fixture.interpreter)
    );
    assert_eq!(
        plan.objects()
            .iter()
            .find(|item| item.role == ObjectRole::Auditor)
            .expect("find matching item")
            .sha256(),
        sha(&fixture.auditor)
    );
    assert_eq!(plan.objects()[0].path(), fixture.target);
    assert!(
        plan.objects()
            .iter()
            .filter(|item| item.role != ObjectRole::Auditor)
            .all(|item| item.required)
    );
    let interpreter = prelaunch::interpreter_identity(&fixture.target)
        .expect("read interpreter identity")
        .expect("read interpreter identity");
    assert!(prelaunch::plan(&fixture.target, &fixture.auditor, &[], &interpreter).is_err());
    plan.revalidate().expect("unchanged files");
}

#[test]
fn rejects_search_and_preload_inputs() {
    let fixture = Fixture::new();
    for variable in [
        "LD_PRELOAD",
        "LD_AUDIT",
        "LD_LIBRARY_PATH",
        "GLIBC_TUNABLES",
    ] {
        assert!(
            fixture.plan(&[(variable.into(), "".into())]).is_err(),
            "{variable}"
        );
    }
    assert!(
        fixture
            .plan(&[("LANG".into(), "C".into()), ("LANG".into(), "C".into())])
            .is_err()
    );
    fs::write(&fixture.preload, b"unexpected.so\n").expect("write file");
    assert!(fixture.plan(&[]).is_err());
}

#[test]
fn rejects_missing_and_ambiguous_dependencies() {
    let fixture = Fixture::new();
    fixture.write_cache(true);
    assert!(fixture.plan(&[]).is_err());
    fs::write(&fixture.cache, make_cache(&[("libc.so.6", &fixture.libc)])).expect("write file");
    assert!(fixture.plan(&[]).is_err());
}

#[test]
fn rejects_modified_auditor_and_inputs() {
    let fixture = Fixture::new();
    let plan = fixture.plan(&[]).expect("plan closure");
    let mut bytes = fs::read(&fixture.auditor).expect("read file");
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    fs::write(&fixture.auditor, bytes).expect("write file");
    assert!(plan.revalidate().is_err());
    assert!(fixture.plan(&[]).is_err());
}

#[test]
fn rejects_rpath() {
    let fixture = Fixture::new();
    let audit = format!("-Wl,-audit,{}", fixture.auditor.display());
    let rpath_link = format!("-Wl,-rpath-link,{}", fixture.directory.path().display());
    let main_src = fixture.directory.path().join("main.c");
    run(
        "clang",
        &[
            path(&main_src),
            "-L",
            path(fixture.directory.path()),
            "-lmiddle",
            &rpath_link,
            &audit,
            "-Wl,-rpath,/tmp",
            "-o",
            path(&fixture.target),
        ],
    );
    assert!(fixture.plan(&[]).is_err());
}

#[test]
fn rejects_privileged_images() {
    let fixture = Fixture::new();
    let mut permissions = fs::metadata(&fixture.target)
        .expect("read metadata")
        .permissions();
    permissions.set_mode(0o4755);
    fs::set_permissions(&fixture.target, permissions).expect("set permissions");
    assert!(fixture.plan(&[]).is_err());
}

#[test]
fn rejects_untrusted_interpreter_and_changed_dependencies() {
    let fixture = Fixture::new();
    assert!(
        build(
            &fixture.target,
            &fixture.auditor,
            &[],
            &"0".repeat(64),
            &fixture.cache,
            &fixture.preload,
            Activation::Audited,
        )
        .is_err()
    );
    let plan = fixture.plan(&[]).expect("plan closure");
    let mut bytes = fs::read(&fixture.leaf).expect("read file");
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    fs::write(&fixture.leaf, bytes).expect("write file");
    assert!(plan.revalidate().is_err());
}

#[test]
fn candidate_requires_final_audit() {
    let fixture = Fixture::new();
    let candidate = fixture.directory.path().join("candidate");
    let main_src = fixture.directory.path().join("main.c");
    let rpath_link = format!("-Wl,-rpath-link,{}", fixture.directory.path().display());
    run(
        "clang",
        &[
            path(&main_src),
            "-L",
            path(fixture.directory.path()),
            "-lmiddle",
            &rpath_link,
            "-o",
            path(&candidate),
        ],
    );
    let digest = sha(&fixture.interpreter);
    let interpreter = prelaunch::interpreter_identity(&candidate)
        .expect("read interpreter identity")
        .expect("read interpreter identity");
    assert!(prelaunch::candidate(&candidate, &fixture.auditor, &[], &interpreter).is_err());
    let planned = build(
        &candidate,
        &fixture.auditor,
        &[],
        &digest,
        &fixture.cache,
        &fixture.preload,
        Activation::Candidate,
    )
    .expect("operation should succeed");
    let final_plan = fixture.plan(&[]).expect("plan launch");
    assert!(planned.same_resolution(&final_plan));
    assert!(!final_plan.same_resolution(&planned));
}

#[test]
fn recognizes_only_frozen_interpreter() {
    let profile =
        fs::read("tools/capture/llvm-observer/process-provider-effects.json").expect("read file");
    assert_eq!(
        prelaunch::profile_sha256(),
        format!("{:x}", Sha256::digest(profile))
    );
    let mut identity = prelaunch::InterpreterIdentity {
        path: "/lib64/ld-linux-x86-64.so.2".into(),
        device: 1,
        inode: 2,
        size: 3,
        sha256: "0460a979877b7d7c1524d800b38205b70a7b27b294f933f05cbc92a77890b3ff".into(),
        build_id: "e2f2bc1f76f8a89c05a7a8a30d489412d05d9ef1".into(),
    };
    assert!(prelaunch::trusted_interpreter(&identity));
    identity.build_id.push('0');
    assert!(!prelaunch::trusted_interpreter(&identity));
    identity.build_id.pop();
    identity.sha256.replace_range(0..1, "f");
    assert!(!prelaunch::trusted_interpreter(&identity));
    identity.sha256.replace_range(0..1, "0");
    identity.path = "/usr/lib/ld-linux-x86-64.so.2".into();
    assert!(!prelaunch::trusted_interpreter(&identity));
    assert!(!prelaunch::trusted_launch_interpreter(&identity));
}

#[test]
fn launch_interpreter_requires_frozen_or_root_owned_abi_loader() {
    let fake = prelaunch::InterpreterIdentity {
        path: "/tmp/ld-linux-x86-64.so.2".into(),
        device: 1,
        inode: 2,
        size: 3,
        sha256: "0".repeat(64),
        build_id: "aa".repeat(20),
    };
    assert!(!prelaunch::trusted_launch_interpreter(&fake));

    let mismatched_stat = prelaunch::InterpreterIdentity {
        path: "/lib64/ld-linux-x86-64.so.2".into(),
        device: u64::MAX,
        inode: u64::MAX,
        size: 1,
        sha256: "0".repeat(64),
        build_id: "aa".repeat(20),
    };
    assert!(!prelaunch::trusted_launch_interpreter(&mismatched_stat));

    if let Ok(Some(host)) = prelaunch::interpreter_identity(Path::new(env!("CARGO_BIN_EXE_wl"))) {
        assert!(prelaunch::trusted_launch_interpreter(&host));
    }
}
