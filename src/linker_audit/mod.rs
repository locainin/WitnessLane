// Runs the selected linker with a private reproduction archive
// Refuses links that cannot be described by the bounded evidence

mod archive;
mod inputs;

use std::env;
use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use nix::fcntl::{FcntlArg, FdFlag, fcntl};
use serde::Serialize;

const LIMIT: u64 = 512 * 1024 * 1024;
const MAP_LIMIT: u64 = 64 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u8,
    linker_sha256: String,
    wrapper_sha256: String,
    archive_sha256: String,
    map_sha256: String,
    output_sha256: String,
    inputs: Vec<archive::Input>,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn variable(name: &str) -> io::Result<String> {
    env::var(name).map_err(|_| invalid("Linker audit configuration is missing"))
}

fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    crate::private::write_private_file(path, bytes, false)
}

fn authorize(directory: &Path, token: &str) -> io::Result<File> {
    if !directory.is_absolute() || directory.canonicalize()? != directory {
        return Err(invalid("Linker audit directory must be canonical"));
    }
    // The open directory keeps later writes anchored if its path is replaced
    let file = crate::private::open_directory(directory)?;
    let metadata = file.metadata()?;
    let current = fs::symlink_metadata(directory)?;
    if !metadata.is_dir()
        || metadata.dev() != current.dev()
        || metadata.ino() != current.ino()
        || metadata.uid() != nix::unistd::Uid::effective().as_raw()
        || metadata.permissions().mode() & 0o077 != 0
        || !(32..=128).contains(&token.len())
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(invalid(
            "Linker audit directory or authorization is invalid",
        ));
    }
    let path = crate::private::fd_path(&file).join("authorization");
    let metadata = fs::symlink_metadata(&path)?;
    if !metadata.is_file()
        || metadata.uid() != nix::unistd::Uid::effective().as_raw()
        || metadata.nlink() != 1
        || metadata.permissions().mode() & 0o077 != 0
        || inputs::read_stable(&path, 128)? != token.as_bytes()
    {
        return Err(invalid("Linker audit authorization is invalid"));
    }
    // One authorization permits one linker process and is not passed to LLD
    fs::remove_file(path)?;
    // LLD must retain the directory handle when it opens the archive
    fcntl(&file, FcntlArg::F_SETFD(FdFlag::empty())).map_err(io::Error::from)?;
    Ok(file)
}

fn checked_arguments() -> io::Result<(Vec<String>, PathBuf)> {
    let arguments: Vec<_> = env::args_os()
        .skip(1)
        .map(|arg| {
            arg.into_string()
                .map_err(|_| invalid("Linker arguments must be UTF-8"))
        })
        .collect::<io::Result<_>>()?;
    if arguments.len() > 4096
        || arguments
            .iter()
            .any(|arg| arg.is_empty() || arg.len() > 32768)
    {
        return Err(invalid("Linker arguments exceed the audit limits"));
    }
    for arg in &arguments {
        // Response expansion and plugins must not bypass input validation
        if arg.starts_with('@')
            || arg.starts_with("-plugin")
            || arg.starts_with("--plugin")
            || arg.starts_with("-load-pass-plugin")
            || arg.starts_with("--load-pass-plugin")
            || arg.starts_with("-lto")
            || arg.starts_with("--lto")
            || arg.starts_with("-thinlto")
            || arg.starts_with("--thinlto")
            || arg == "-fat-lto-objects"
            || arg == "--fat-lto-objects"
            || arg.starts_with("-flto")
            || arg.starts_with("-reproduce")
            || arg.starts_with("--reproduce")
            || arg.starts_with("-dependency-file")
            || arg.starts_with("--dependency-file")
            || arg.starts_with("--Map")
            || arg.starts_with("-Map")
            || arg == "-M"
            || arg == "-print-map"
            || arg == "--print-map"
            || arg == "-cref"
            || arg == "--cref"
            || arg == "--"
        {
            return Err(invalid(
                "Unsupported linker response, plugin, or LTO option",
            ));
        }
    }
    let mut output = None;
    let mut index = 0;
    while index < arguments.len() {
        let argument = &arguments[index];
        let value = if argument == "-o" || argument == "--output" {
            index += 1;
            Some(
                arguments
                    .get(index)
                    .ok_or_else(|| invalid("Linker output is missing"))?,
            )
        } else if let Some(value) = argument.strip_prefix("--output=") {
            if output.replace(PathBuf::from(value)).is_some() || value.is_empty() || value == "-" {
                return Err(invalid("Linker output is ambiguous"));
            }
            None
        } else {
            if argument.starts_with("-o") {
                return Err(invalid("Unsupported joined linker output option"));
            }
            None
        };
        if let Some(value) = value
            && (value.is_empty() || value == "-" || output.replace(PathBuf::from(value)).is_some())
        {
            return Err(invalid("Linker output is ambiguous"));
        }
        index += 1;
    }
    Ok((
        arguments,
        output.ok_or_else(|| invalid("Linker output is missing"))?,
    ))
}

/// Runs one linker audit using a private evidence directory
///
/// # Errors
///
/// Returns an error if authorization, linker inputs, or evidence are invalid
pub fn run() -> io::Result<()> {
    let directory = PathBuf::from(variable("WL_LINKER_AUDIT_DIR")?);
    let linker = PathBuf::from(variable("WL_LINKER_AUDIT_LINKER")?);
    let expected = variable("WL_LINKER_AUDIT_SHA256")?;
    let token = variable("WL_LINKER_AUDIT_TOKEN")?;
    if !linker.is_absolute()
        || linker.file_name().and_then(|name| name.to_str()) != Some("ld.lld")
        || expected.len() != 64
        || !expected
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(invalid("The selected LLD identity is invalid"));
    }
    let directory = authorize(&directory, &token)?;
    let directory_path = crate::private::fd_path(&directory);
    let (mut arguments, output_path) = checked_arguments()?;
    let (linker_file, linker_sha256, linker_identity) = inputs::pinned_linker(&linker, LIMIT)?;
    if linker_sha256 != expected {
        return Err(invalid("The selected linker changed"));
    }
    let wrapper = env::current_exe()?;
    let wrapper_sha256 = inputs::digest_stable(&wrapper, LIMIT)?;
    let archive_path = directory_path.join("reproduce.tar");
    // Reserve the archive with private permissions before LLD opens it
    write_private(&archive_path, &[])?;
    let map_path = directory_path.join("link.map");
    write_private(&map_path, &[])?;
    // The pinned linker writes one map for the same invocation as the archive
    arguments.push(format!("--Map={}", map_path.display()));
    arguments.push("--cref".to_owned());
    arguments.push(format!("--reproduce={}", archive_path.display()));
    let mut recorded = vec![linker.to_string_lossy().into_owned()];
    recorded.extend(arguments.iter().cloned());
    write_private(
        &directory_path.join("argv.json"),
        &serde_json::to_vec(&recorded)?,
    )?;
    // Execute the same open file whose bytes were checked above
    let executable = format!("/proc/self/fd/{}", linker_file.as_raw_fd());
    let status = Command::new(executable)
        .arg0(&linker)
        .args(&arguments)
        .env_clear()
        .env("LANG", "C")
        .status()?;
    if !status.success() {
        return Err(invalid("The selected linker did not complete"));
    }
    inputs::verify_identity(&linker_file, &linker, &linker_identity)?;
    if inputs::digest_stable(&linker, LIMIT)? != expected
        || inputs::digest_stable(&wrapper, LIMIT)? != wrapper_sha256
    {
        return Err(invalid("A linker tool changed during the link"));
    }
    let (inputs, archive_sha256) = archive::read(&archive_path, LIMIT)?;
    let map_sha256 = inputs::digest_output(&map_path, MAP_LIMIT)?;
    let output_sha256 = inputs::digest_output(&output_path, LIMIT)?;
    for input in &inputs {
        if inputs::digest_stable(Path::new(&input.path), LIMIT)? != input.sha256 {
            return Err(invalid("A linker input changed after it was read"));
        }
    }
    let manifest = Manifest {
        version: 1,
        linker_sha256: expected,
        wrapper_sha256,
        archive_sha256,
        map_sha256,
        output_sha256,
        inputs,
    };
    write_private(
        &directory_path.join("manifest.json"),
        &serde_json::to_vec(&manifest)?,
    )
}
