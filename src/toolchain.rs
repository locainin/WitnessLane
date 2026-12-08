// Discovers and prepares the compiler profile for local capture
// Checks tool versions and retained standard-library artifacts
// Uses a private cache and verifies its manifest before reuse

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::process::{self, Limits, Termination};

pub const TARGET: &str = "x86_64-unknown-linux-gnu";
const NIGHTLY: &str = "nightly-2026-08-01";
const COMMIT: &str = "ad3d0bc141a02cf446e384136d250a1f6950fed5";
pub(crate) fn qualified_banner(line: &str, prefix: &str, version: &str) -> bool {
    // Build details may follow the exact qualified version token
    let mut tokens = line.split_whitespace();
    prefix
        .split_whitespace()
        .all(|token| tokens.next() == Some(token))
        && tokens.next() == Some(version)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CaptureProfile {
    #[default]
    Observe,
    ObserveTsan,
}

impl CaptureProfile {
    /// Select the capture profile from the options object
    ///
    /// # Errors
    /// Returns an error when the options or profile are not supported
    pub fn from_capture_options(options: &serde_json::Value) -> io::Result<Self> {
        if !options.is_object() {
            return Err(invalid("Capture options must be an object"));
        }
        match options.get("profile") {
            None => Ok(Self::Observe),
            Some(value) if value == "observe" => Ok(Self::Observe),
            Some(value) if value == "observe-tsan" => Ok(Self::ObserveTsan),
            _ => Err(invalid("Unsupported capture profile")),
        }
    }

    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Observe => "observe",
            Self::ObserveTsan => "observe-tsan",
        }
    }
}

// The complete library closure is needed for synchronized Rust code to be visible to TSan
pub const STDLIB_CRATES: &[&str] = &[
    "addr2line",
    "adler2",
    "alloc",
    "cfg_if",
    "compiler_builtins",
    "core",
    "gimli",
    "hashbrown",
    "libc",
    "memchr",
    "miniz_oxide",
    "object",
    "panic_abort",
    "panic_unwind",
    "proc_macro",
    "rustc_demangle",
    "rustc_literal_escaper",
    "rustc_std_workspace_alloc",
    "rustc_std_workspace_core",
    "std",
    "std_detect",
    "unwind",
];

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Manifest {
    pub rustc: String,
    pub clang: String,
    pub libraries: BTreeMap<String, String>,
}

pub struct Toolchain {
    pub rustc: PathBuf,
    pub cargo: PathBuf,
    pub clang: PathBuf,
    pub symbolizer: PathBuf,
    pub rust_version: String,
    pub clang_version: String,
    pub sysroot: PathBuf,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn digest(path: &Path) -> io::Result<String> {
    let mut input = File::open(path)?;
    let mut hasher = Sha256::new();
    io::copy(&mut input, &mut hasher)?;
    Ok(format!("{:x}", hasher.finalize()))
}

/// Record the identities of the complete instrumented standard library
///
/// # Errors
/// Returns an error if a library is missing, invalid, duplicated, or unreadable
pub fn create_manifest(directory: &Path, rustc: &str, clang: &str) -> io::Result<Manifest> {
    let mut crates = BTreeSet::new();
    let mut libraries = BTreeMap::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            return Err(invalid("stdlib contains a non-regular file"));
        }
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| invalid("invalid stdlib file name"))?;
        let stem = name
            .strip_prefix("lib")
            .and_then(|name| name.strip_suffix(".rlib"))
            .ok_or_else(|| invalid("unexpected stdlib file"))?;
        let (crate_name, hash) = stem
            .rsplit_once('-')
            .ok_or_else(|| invalid("missing stdlib identity"))?;
        if hash.is_empty()
            || !hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !crates.insert(crate_name.to_owned())
        {
            return Err(invalid("ambiguous stdlib library"));
        }
        libraries.insert(name, digest(&entry.path())?);
    }
    let expected: BTreeSet<_> = STDLIB_CRATES
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    if crates != expected {
        return Err(invalid("instrumented Rust standard library is incomplete"));
    }
    Ok(Manifest {
        rustc: rustc.to_owned(),
        clang: clang.to_owned(),
        libraries,
    })
}

/// Check that the compiler profile and library files match a saved manifest
///
/// # Errors
/// Returns an error if the profile or library files differ or cannot be read
pub fn verify_manifest(
    directory: &Path,
    manifest: &Manifest,
    rustc: &str,
    clang: &str,
) -> io::Result<()> {
    if manifest.rustc != rustc || manifest.clang != clang {
        return Err(invalid("compiler profile changed"));
    }
    if &create_manifest(directory, rustc, clang)? != manifest {
        return Err(invalid("instrumented standard library changed"));
    }
    Ok(())
}

/// Copy built standard-library archives into a private destination
///
/// # Errors
/// Returns an error if an input cannot be read or a destination cannot be created
pub fn collect_built_libraries(build: &Path, destination: &Path) -> io::Result<()> {
    for package in fs::read_dir(build)? {
        let package = package?;
        if !package.file_type()?.is_dir() {
            continue;
        }
        for variant in fs::read_dir(package.path())? {
            let variant = variant?;
            if !variant.file_type()?.is_dir() {
                continue;
            }
            let out = variant.path().join("out");
            if !out.is_dir() {
                continue;
            }
            for entry in fs::read_dir(out)? {
                let entry = entry?;
                if entry.path().extension().is_some_and(|ext| ext == "rlib") {
                    let target = destination.join(entry.file_name());
                    let mut target_file = OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .mode(0o600)
                        .open(target)?;
                    io::copy(&mut File::open(entry.path())?, &mut target_file)?;
                }
            }
        }
    }
    Ok(())
}

fn find_executable(name: &str) -> io::Result<PathBuf> {
    use nix::fcntl::{AT_FDCWD, AtFlags};
    use nix::unistd::{AccessFlags, faccessat};
    let paths = env::var_os("PATH")
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "PATH is not set"))?;
    for directory in env::split_paths(&paths) {
        let path = directory.join(name);
        if let Ok(metadata) = fs::metadata(&path)
            && metadata.is_file()
            && faccessat(AT_FDCWD, &path, AccessFlags::X_OK, AtFlags::AT_EACCESS).is_ok()
        {
            return fs::canonicalize(path);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("{name} is required but was not found on PATH"),
    ))
}

fn checked_output(command: Command, seconds: u64, max_bytes: usize) -> io::Result<String> {
    let program = command.get_program().to_owned();
    let result = process::run(
        command,
        Limits {
            deadline: Duration::from_secs(seconds),
            output_bytes: max_bytes,
        },
        None,
    )?;
    if result.termination == Termination::Canceled {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            format!("\"{}\" was canceled", program.display()),
        ));
    }
    if result.termination != Termination::Exited(0)
        || result.truncated.stdout()
        || result.truncated.stderr()
    {
        return Err(io::Error::other(format!(
            "\"{}\" did not complete ({:?}): {}",
            program.display(),
            result.termination,
            String::from_utf8_lossy(&result.stderr)
        )));
    }
    String::from_utf8(result.stdout).map_err(io::Error::other)
}

impl Toolchain {
    /// Locate the compiler's own sysroot independently of the rebuilt target sysroot
    ///
    /// # Errors
    /// Returns an error if the compiler path does not contain a sysroot
    pub fn compiler_sysroot(&self) -> io::Result<PathBuf> {
        self.rustc
            .parent()
            .and_then(Path::parent)
            .filter(|path| !path.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .ok_or_else(|| invalid("The Rust compiler sysroot is unavailable"))
    }

    /// Check whether the compiler sysroot contains the development metadata
    ///
    /// # Errors
    /// Returns an error if the sysroot is invalid or its directory cannot be read
    pub fn has_rustc_dev(&self) -> io::Result<bool> {
        let directory = self
            .compiler_sysroot()?
            .join("lib/rustlib")
            .join(TARGET)
            .join("lib");
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            if entry.file_type()?.is_file()
                && name.to_str().is_some_and(|name| {
                    name.starts_with("librustc_interface-")
                        && Path::new(name)
                            .extension()
                            .is_some_and(|ext| ext == "rmeta")
                })
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Discover the qualified Rust and `ThreadSanitizer` toolchain
    ///
    /// # Errors
    /// Returns an error when required tools are unavailable or do not match the profile
    pub fn discover() -> io::Result<Self> {
        Self::discover_for(true, CaptureProfile::ObserveTsan)
    }

    /// Discover the tools required for the selected language and capture profile
    ///
    /// # Errors
    /// Returns an error on unsupported platforms, missing tools, or mismatched versions
    pub fn discover_for(rust: bool, profile: CaptureProfile) -> io::Result<Self> {
        if !cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            return Err(io::Error::other(
                "The qualified local profile currently requires x86_64 Linux",
            ));
        }
        let clang = find_executable("clang")?;
        let mut query = Command::new(&clang);
        query.arg("--version");
        let clang_version = checked_output(query, 15, 16_384)?;
        if !clang_version
            .lines()
            .next()
            .is_some_and(|line| qualified_banner(line, "clang version ", "23.1.5"))
        {
            return Err(invalid(
                "This local profile requires the qualified Clang 23.1.5 runtime",
            ));
        }
        let symbolizer = if profile == CaptureProfile::ObserveTsan {
            find_executable("llvm-symbolizer")?
        } else {
            PathBuf::new()
        };
        if !rust {
            return Ok(Self {
                rustc: PathBuf::new(),
                cargo: PathBuf::new(),
                clang,
                symbolizer,
                rust_version: "Rust not used".into(),
                clang_version,
                sysroot: PathBuf::new(),
            });
        }
        let rustup = find_executable("rustup")?;
        let mut query = Command::new(rustup);
        query.args(["run", NIGHTLY, "rustc", "--print", "sysroot"]);
        let rust_root = checked_output(query, 15, 16_384)?;
        let rust_root = PathBuf::from(rust_root.trim());
        let rustc = rust_root.join("bin/rustc");
        let cargo = rust_root.join("bin/cargo");
        let mut query = Command::new(&rustc);
        query.arg("-vV");
        let rust_version = checked_output(query, 15, 16_384)?;
        if !rust_version
            .lines()
            .any(|line| line == format!("commit-hash: {COMMIT}"))
        {
            return Err(invalid(
                "The installed Rust nightly does not match the qualified profile",
            ));
        }
        Ok(Self {
            rustc,
            cargo,
            clang,
            symbolizer,
            rust_version,
            clang_version,
            sysroot: rust_root,
        })
    }

    #[must_use]
    pub fn identity(&self) -> String {
        format!(
            "{}; {}; {}",
            self.clang_version.lines().next().unwrap_or("clang"),
            self.rust_version.lines().next().unwrap_or("rustc"),
            TARGET
        )
    }

    /// Use a previously verified instrumented standard library
    ///
    /// # Errors
    /// Returns an error if the cached sysroot is missing, invalid, or unreadable
    pub fn use_prepared_sysroot(&mut self) -> io::Result<()> {
        // Isolated companions must not start a standard-library build
        let cache = crate::private::cache_root()?.join("witnesslane/tsan");
        self.sysroot = self.active_sysroot(&cache).map_err(|error| {
            io::Error::new(
                error.kind(),
                format!("No verified TSan Rust standard library; run wl setup ({error})"),
            )
        })?;
        Ok(())
    }

    /// Reuse or build a verified instrumented standard library
    ///
    /// # Errors
    /// Returns an error if setup is canceled, fails, times out, or finds invalid files
    pub fn prepare(&mut self) -> io::Result<()> {
        let cache = crate::private::cache_root()?.join("witnesslane/tsan");
        crate::private::create_private_directory(&cache)?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
            .open(cache.join("setup.lock"))?;
        if !lock.metadata()?.is_file() {
            return Err(invalid("Toolchain lock must be a regular file"));
        }
        let started = Instant::now();
        loop {
            match lock.try_lock() {
                Ok(()) => break,
                Err(fs::TryLockError::Error(error)) => return Err(error),
                Err(fs::TryLockError::WouldBlock) => {
                    if process::cancellation_requested() {
                        return Err(io::Error::new(io::ErrorKind::Interrupted, "Setup canceled"));
                    }
                    if started.elapsed() >= Duration::from_secs(180) {
                        return Err(io::Error::other("Timed out waiting for toolchain setup"));
                    }
                    thread::sleep(Duration::from_millis(200));
                }
            }
        }
        if let Ok(path) = self.active_sysroot(&cache) {
            self.sysroot = path;
            return Ok(());
        }
        if !self
            .compiler_sysroot()?
            .join("lib/rustlib/src/rust/library/Cargo.lock")
            .is_file()
        {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Install rust-src for nightly-2026-08-01",
            ));
        }
        eprintln!(
            "Preparing the instrumented Rust standard library from installed offline sources..."
        );
        self.sysroot = self.build_sysroot(&cache)?;
        Ok(())
    }

    fn active_sysroot(&self, cache: &Path) -> io::Result<PathBuf> {
        let active = String::from_utf8(crate::private::read_bounded_regular(
            &cache.join("active"),
            128,
        )?)
        .map_err(io::Error::other)?;
        let id = active
            .trim()
            .strip_prefix("gen-")
            .ok_or_else(|| invalid("Invalid toolchain generation"))?;
        uuid::Uuid::parse_str(id).map_err(|_| invalid("Invalid toolchain generation"))?;
        let root = cache.join(active.trim());
        if !fs::symlink_metadata(&root)?.is_dir() {
            return Err(invalid("Invalid toolchain generation"));
        }
        let bytes = crate::private::read_bounded_regular(&root.join("manifest.json"), 65_536)?;
        let manifest: Manifest = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        verify_manifest(
            &root.join("lib/rustlib").join(TARGET).join("lib"),
            &manifest,
            &self.rust_version,
            &self.clang_version,
        )?;
        Ok(root)
    }

    fn build_sysroot(&self, cache: &Path) -> io::Result<PathBuf> {
        let staging = tempfile::Builder::new()
            .prefix("build-")
            .tempdir_in(cache)?;
        let project = staging.path().join("project");
        fs::create_dir_all(project.join("src"))?;
        fs::write(
            project.join("Cargo.toml"),
            "[package]\nname='witness-tsan-stdlib'\nversion='0.1.0'\nedition='2024'\n",
        )?;
        fs::write(project.join("src/main.rs"), "fn main() {}\n")?;
        let flags = [
            "-Zsanitizer=thread".to_owned(),
            "-Zexternal-clangrt".to_owned(),
            format!("-Clinker={}", self.clang.display()),
            "-Clink-arg=-fsanitize=thread".to_owned(),
        ]
        .join("\x1f");
        let mut command = Command::new(&self.cargo);
        command
            .current_dir(&project)
            .args([
                "build",
                "-Zbuild-std",
                "--offline",
                "--jobs=2",
                "--target",
                TARGET,
            ])
            .env("RUSTC", &self.rustc)
            .env("CARGO_INCREMENTAL", "0")
            .env("CARGO_PROFILE_DEV_DEBUG", "0")
            .env("CARGO_TERM_COLOR", "never")
            .env("CARGO_ENCODED_RUSTFLAGS", flags)
            .env("TMPDIR", staging.path());
        checked_output(command, 600, 1024 * 1024)?;
        let root = staging.path().join("sysroot");
        let destination = root.join("lib/rustlib").join(TARGET).join("lib");
        fs::create_dir_all(&destination)?;
        let built = project.join("target").join(TARGET).join("debug/build");
        collect_built_libraries(&built, &destination)?;
        let manifest = create_manifest(&destination, &self.rust_version, &self.clang_version)?;
        let std_name = manifest
            .libraries
            .keys()
            .find(|name| name.starts_with("libstd-"))
            .ok_or_else(|| invalid("Missing Rust stdlib"))?;
        let nm = find_executable("nm")?;
        let mut query = Command::new(nm);
        query.arg("-u").arg(destination.join(std_name));
        let symbols = checked_output(query, 30, 8 * 1024 * 1024)?;
        if !symbols.contains("__tsan_") {
            return Err(invalid(
                "Built Rust standard library lacks TSan instrumentation",
            ));
        }
        let mut manifest_file = fs::File::create(root.join("manifest.json"))?;
        manifest_file.write_all(&serde_json::to_vec(&manifest)?)?;
        manifest_file.sync_all()?;
        drop(manifest_file);
        if let Ok(dir) = fs::File::open(&root) {
            let _ = dir.sync_all();
        }
        let generation = format!("gen-{}", uuid::Uuid::new_v4());
        let final_root = cache.join(&generation);
        fs::rename(root, &final_root)?;
        let mut pointer = tempfile::NamedTempFile::new_in(cache)?;
        pointer.write_all(generation.as_bytes())?;
        pointer.as_file().sync_all()?;
        pointer
            .persist(cache.join("active"))
            .map_err(|error| error.error)?;
        if let Ok(dir) = fs::File::open(cache) {
            let _ = dir.sync_all();
        }
        Ok(final_root)
    }
}
