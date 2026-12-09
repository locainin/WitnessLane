// Exercises the linker wrapper through a real Clang and LLD link
// Keeps captured paths in a private test directory

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::inputs;

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

fn executable(name: &str) -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").expect("read env var"))
        .map(|directory| directory.join(name))
        .find(|path| path.is_file())
        .map(|path| std::path::absolute(path).expect("find matching item"))
        .expect("find matching item")
}

fn digest(path: &Path) -> String {
    format!("{:x}", Sha256::digest(fs::read(path).expect("read file")))
}

struct Link {
    work: tempfile::TempDir,
    audit: PathBuf,
    linker: PathBuf,
}

impl Link {
    fn new() -> Self {
        let work = tempfile::tempdir().expect("create temp dir");
        let audit = work.path().join("audit");
        fs::create_dir(&audit).expect("create directory");
        fs::set_permissions(&audit, fs::Permissions::from_mode(0o700)).expect("set permissions");
        fs::write(audit.join("authorization"), TOKEN).expect("write file");
        fs::set_permissions(
            audit.join("authorization"),
            fs::Permissions::from_mode(0o600),
        )
        .expect("set permissions");
        fs::write(work.path().join("main.c"), "int main(void) { return 0; }\n")
            .expect("write file");
        Self {
            work,
            audit,
            linker: executable("ld.lld"),
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(executable("clang"));
        command
            .current_dir(self.work.path())
            .arg(format!(
                "-fuse-ld={}",
                env!("CARGO_BIN_EXE_wl-linker-audit")
            ))
            .arg("main.c")
            .args(["-o", "program"])
            .env("WL_LINKER_AUDIT_LINKER", &self.linker)
            .env("WL_LINKER_AUDIT_SHA256", digest(&self.linker))
            .env("WL_LINKER_AUDIT_DIR", &self.audit)
            .env("WL_LINKER_AUDIT_TOKEN", TOKEN);
        command
    }

    fn run(&self) -> Output {
        self.command().output().expect("run command")
    }
}

#[test]
fn records_selected_linker_and_inputs() {
    let link = Link::new();
    let output = link.run();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!link.audit.join("authorization").exists());
    let argv: Vec<String> =
        serde_json::from_slice(&fs::read(link.audit.join("argv.json")).expect("read file"))
            .expect("parse JSON");
    assert!(argv.iter().any(|arg| arg == "-o"));
    assert!(argv.iter().any(|arg| arg.starts_with("--reproduce=")));
    let manifest: Value =
        serde_json::from_slice(&fs::read(link.audit.join("manifest.json")).expect("read file"))
            .expect("parse JSON");
    assert_eq!(manifest["version"], 1);
    assert_eq!(manifest["linkerSha256"], digest(&link.linker));
    let inputs = manifest["inputs"].as_array().expect("expected JSON array");
    assert!(inputs.iter().any(|input| {
        input["path"]
            .as_str()
            .expect("expected JSON string")
            .ends_with("/libc.so")
    }));
    let archive = link.audit.join("reproduce.tar");
    assert_eq!(manifest["archiveSha256"], digest(&archive));
    let map = link.audit.join("link.map");
    assert_eq!(manifest["mapSha256"], digest(&map));
    assert_eq!(
        manifest["outputSha256"],
        digest(&link.work.path().join("program"))
    );
    let map_text = fs::read_to_string(map).expect("read file as UTF-8");
    assert!(map_text.contains("Cross Reference Table"));
    assert!(map_text.contains("main"));
    let list = Command::new("tar")
        .args(["-tf"])
        .arg(&archive)
        .output()
        .expect("run command");
    assert!(list.status.success());
    assert!(
        String::from_utf8(list.stdout)
            .expect("decode UTF-8")
            .contains("libc.so")
    );
    let libc = inputs
        .iter()
        .find(|input| {
            input["path"]
                .as_str()
                .expect("expected JSON string")
                .ends_with("/libc.so")
        })
        .expect("find matching item");
    let member = format!(
        "reproduce{}",
        libc["path"].as_str().expect("expected JSON string")
    );
    let archived = Command::new("tar")
        .args(["-xOf"])
        .arg(archive)
        .arg(member)
        .output()
        .expect("run command");
    assert!(archived.status.success());
    assert_eq!(
        libc["sha256"],
        format!("{:x}", Sha256::digest(archived.stdout))
    );
    assert!(
        Command::new(link.work.path().join("program"))
            .status()
            .expect("run command")
            .success()
    );
}

#[test]
fn rejects_invalid_audit_setup() {
    let link = Link::new();
    let bad_digest = link
        .command()
        .env("WL_LINKER_AUDIT_SHA256", "0".repeat(64))
        .output()
        .expect("run command");
    assert!(!bad_digest.status.success());
    let bad_token = link
        .command()
        .env("WL_LINKER_AUDIT_TOKEN", "bad")
        .output()
        .expect("run command");
    assert!(!bad_token.status.success());
    fs::set_permissions(&link.audit, fs::Permissions::from_mode(0o755)).expect("set permissions");
    assert!(!link.run().status.success());
    assert!(!link.audit.join("manifest.json").exists());
}

#[test]
fn rejects_reused_authorization() {
    let link = Link::new();
    assert!(link.run().status.success());
    assert!(!link.run().status.success());
}

#[test]
fn rejects_response_and_plugin_options() {
    for argument in [
        "@link.rsp",
        "--plugin=unapproved.so",
        "--load-pass-plugin=unapproved.so",
        "--lto-O0",
        "--fat-lto-objects",
        "--Map=other.map",
        "--cref",
    ] {
        let link = Link::new();
        fs::write(link.work.path().join("link.rsp"), "--version\n").expect("write file");
        let output = link
            .command()
            .arg(format!("-Wl,{argument}"))
            .output()
            .expect("run command");
        assert!(!output.status.success(), "accepted {argument}");
        assert!(!link.audit.join("manifest.json").exists());
    }
}

#[test]
fn enforces_input_limits() {
    let work = tempfile::tempdir().expect("create temp dir");
    let path = work.path().join("input");
    fs::write(&path, b"").expect("write file");
    assert_eq!(
        inputs::read_stable(&path, 0).expect("write descriptor"),
        [] as [u8; 0]
    );
    fs::write(&path, b"abc").expect("write file");
    assert_eq!(
        inputs::read_stable(&path, 3).expect("write descriptor"),
        b"abc"
    );
    assert!(inputs::read_stable(&path, 2).is_err());
    assert!(inputs::digest_stable(&path, 2).is_err());
    assert!(inputs::digest_output(&path, 2).is_err());
    assert!(inputs::reject_lto(b"\x7fELF\x02\x01\x01").is_err());
}

#[test]
fn rejects_llvm_bitcode_input() {
    let link = Link::new();
    fs::write(
        link.work.path().join("helper.c"),
        "int helper(void) { return 1; }\n",
    )
    .expect("write file");
    let bitcode = Command::new(executable("clang"))
        .current_dir(link.work.path())
        .args(["-flto", "-c", "helper.c", "-o", "bitcode.o"])
        .output()
        .expect("run command");
    assert!(bitcode.status.success());
    let output = link
        .command()
        .arg("bitcode.o")
        .output()
        .expect("run command");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("Link-time optimization"));
    assert!(!link.audit.join("manifest.json").exists());
}

#[test]
fn detects_replaced_then_restored_linker_bytes() {
    let work = tempfile::tempdir().expect("create temp dir");
    let source = executable("ld.lld");
    let path = work.path().join("ld.lld");
    fs::copy(source, &path).expect("copy file");
    let bytes = inputs::read_stable(&path, 1024 * 1024).expect("copy file");
    let (file, original, identity) =
        inputs::pinned_linker(&path, 1024 * 1024).expect("operation should succeed");
    assert_eq!(
        inputs::digest_stable(&path, 1024 * 1024).expect("operation should succeed"),
        original
    );
    assert!(inputs::reject_lto(b"BC\xc0\xde").is_err());
    fs::write(&path, b"temporary replacement").expect("write file");
    fs::write(&path, bytes).expect("write file");
    assert!(inputs::verify_identity(&file, &path, &identity).is_err());
    let output_link = work.path().join("linked-output");
    std::os::unix::fs::symlink(&path, &output_link).expect("create symlink");
    assert!(inputs::digest_output(&output_link, 1024 * 1024).is_err());
}
