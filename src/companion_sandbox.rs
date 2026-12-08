// Runs optional companion targets with private process, mount and network namespaces

use std::fs::OpenOptions;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::process::{self, Limits, Termination};

pub(crate) const SYMBOLIZER_PATH: &str = "/wl-compiler/llvm-symbolizer";

fn isolated() -> Command {
    let mut command = Command::new("bwrap");
    command.env_clear().env("PATH", "/usr/bin:/bin");
    command.args([
        "--unshare-all",
        "--unshare-user",
        "--disable-userns",
        "--unshare-pid",
        "--as-pid-1",
        "--new-session",
        "--die-with-parent",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/usr/bin",
        "/usr/bin",
        "--symlink",
        "usr/bin",
        "/bin",
    ]);
    // Keep the host loader layout without importing a home directory or the host root
    for path in ["/usr/lib", "/usr/lib64", "/lib", "/lib64"] {
        if Path::new(path).is_dir() {
            command.args(["--ro-bind", path, path]);
        }
    }
    command.args([
        "--proc", "/proc", "--dev", "/dev", "--size", "33554432", "--tmpfs", "/tmp",
    ]);
    command
}

/// Checks whether the isolated companion can start
///
/// # Errors
///
/// Returns an error if sandbox setup fails or is canceled
pub fn is_available() -> io::Result<()> {
    // Check the kernel permissions as well as the installed executable
    let mut command = isolated();
    command.args(["--", "/usr/bin/true"]);
    let result = process::run(
        command,
        Limits {
            deadline: Duration::from_secs(3),
            output_bytes: 2048,
        },
        None,
    )
    .map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("companion isolation unavailable (bwrap): {error}"),
        )
    })?;
    match result.termination {
        Termination::Exited(0) => Ok(()),
        Termination::Canceled => Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Companion isolation check canceled",
        )),
        _ => Err(io::Error::other(format!(
            "companion isolation unavailable: {}",
            String::from_utf8_lossy(&result.stderr).trim()
        ))),
    }
}

/// Prepares the isolated target and its read-only symbolizer
///
/// # Errors
///
/// Returns an error if a required file or compiler resource is unavailable
pub fn command(
    program: &Path,
    work: &Path,
    compiler: &Path,
    symbolizer: &Path,
) -> io::Result<Command> {
    let work = work.canonicalize()?;
    let program = program.canonicalize()?;
    let compiler = compiler.canonicalize()?;
    let symbolizer = symbolizer.canonicalize()?;
    let metadata = symbolizer.metadata()?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o111 == 0 {
        return Err(io::Error::other("Companion symbolizer is unavailable"));
    }
    if program.parent() != Some(work.as_path()) {
        return Err(io::Error::other(
            "Companion target is outside its build directory",
        ));
    }
    // Ask the checked compiler for its installed resource location without building source
    let mut query = Command::new(&compiler);
    query
        .env_clear()
        .env("LANG", "C")
        .arg("-print-resource-dir");
    let output = process::run(
        query,
        Limits {
            deadline: Duration::from_secs(3),
            output_bytes: 4096,
        },
        None,
    )?;
    if output.termination == Termination::Canceled {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Pinned Clang resource query was canceled",
        ));
    }
    if output.termination != Termination::Exited(0) || output.truncated.stdout() {
        return Err(io::Error::other("Pinned Clang resource query failed"));
    }
    let resource_text = std::str::from_utf8(&output.stdout)
        .map_err(|_| io::Error::other("Pinned Clang resource path is invalid"))?
        .trim();
    let resource = Path::new(resource_text);
    if !resource.is_absolute() || !resource.join("include/stddef.h").is_file() {
        return Err(io::Error::other(
            "Pinned Clang resource directory is unavailable",
        ));
    }
    if !Path::new("/usr/include").is_dir() {
        return Err(io::Error::other("System C headers are unavailable"));
    }
    // Put the sanitizer flags after the target's arguments
    let wrapper = work.join("companion-cc");
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o500)
        .open(&wrapper)?;
    file.write_all(b"#!/bin/sh\nexec /wl-compiler/clang \"$@\" -fsanitize=thread -fno-omit-frame-pointer -resource-dir /wl-compiler/resource\n")?;
    // TSan appends the target's namespace PID to its log prefix
    let log = work.join("tsan/report.1");
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&log)?;
    // The compiler and headers remain read-only beside the private scratch space
    let mut command = isolated();
    command
        .args([
            "--dir",
            "/wl-compiler",
            "--ro-bind",
            "/usr/include",
            "/usr/include",
        ])
        .arg("--ro-bind")
        .arg(&compiler)
        .arg("/wl-compiler/clang")
        .arg("--ro-bind")
        .arg(&symbolizer)
        .arg(SYMBOLIZER_PATH)
        .arg("--ro-bind")
        .arg(resource)
        .arg("/wl-compiler/resource")
        .arg("--ro-bind")
        .arg(&wrapper)
        .arg("/wl-compiler/cc")
        .arg("--ro-bind")
        .arg(&program)
        .arg(&program)
        .arg("--bind")
        .arg(&log)
        .arg(&log)
        .arg("--chdir")
        .arg(&work)
        .args(["--remount-ro", "/", "--"])
        .arg(program);
    Ok(command)
}
