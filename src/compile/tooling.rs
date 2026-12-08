// Discovers the compiler tools used by the observer build
// Rejects toolchains outside the qualified LLVM release

use std::env;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use nix::fcntl::{AT_FDCWD, AtFlags};
use nix::unistd::{AccessFlags, faccessat};

use crate::process::{self, Limits, Termination};

use super::CompilerTools;

pub(super) fn find_tool(name: &str) -> io::Result<PathBuf> {
    let paths = env::var_os("PATH").ok_or_else(|| io::Error::other("PATH is not set"))?;
    env::split_paths(&paths)
        .map(|path| path.join(name))
        .find(|path| {
            path.metadata().is_ok_and(|info| info.is_file())
                && faccessat(AT_FDCWD, path, AccessFlags::X_OK, AtFlags::AT_EACCESS).is_ok()
        })
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("{name} is unavailable")))
        // Anchor relative PATH entries without resolving the invoked basename
        .and_then(std::path::absolute)
}

fn tool_output(program: &Path, args: &[&str]) -> io::Result<String> {
    let mut command = Command::new(program);
    command.args(args).env("LANG", "C");
    let result = process::run(
        command,
        Limits {
            deadline: Duration::from_secs(15),
            output_bytes: 16_384,
        },
        None,
    )?;
    if result.termination != Termination::Exited(0)
        || result.truncated.stdout()
        || result.truncated.stderr()
    {
        return Err(io::Error::other(
            "Compiler observer tool could not be verified",
        ));
    }
    String::from_utf8(result.stdout).map_err(io::Error::other)
}

impl CompilerTools {
    pub(crate) fn opt_version_line(&self) -> Option<&str> {
        self.opt_version
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with("LLVM version "))
    }

    /// Discover the qualified compiler observer tools
    ///
    /// # Errors
    /// Returns an error if a tool is missing, fails, or reports an unsupported version
    pub fn discover() -> io::Result<Self> {
        let cxx = find_tool("clang++")?;
        let config = find_tool("llvm-config")?;
        let opt = find_tool("opt")?;
        let (cxx_version, llvm_version, opt_version) = std::thread::scope(|scope| {
            let cxx_job = scope.spawn(|| tool_output(&cxx, &["--version"]));
            let llvm_job = scope.spawn(|| tool_output(&config, &["--version"]));
            let opt_job = scope.spawn(|| tool_output(&opt, &["--version"]));
            let cxx_res = cxx_job
                .join()
                .map_err(|_| io::Error::other("Compiler version probe panicked"))?;
            let llvm_res = llvm_job
                .join()
                .map_err(|_| io::Error::other("LLVM config version probe panicked"))?;
            let opt_res = opt_job
                .join()
                .map_err(|_| io::Error::other("LLVM opt version probe panicked"))?;
            Ok::<_, io::Error>((cxx_res?, llvm_res?, opt_res?))
        })?;
        if !cxx_version.lines().next().is_some_and(|line| {
            crate::toolchain::qualified_banner(line, "clang version ", "23.1.5")
        }) || llvm_version.trim() != "23.1.5"
            || !opt_version.lines().any(|line| {
                crate::toolchain::qualified_banner(line.trim(), "LLVM version ", "23.1.5")
            })
        {
            return Err(io::Error::other(
                "Compiler observer requires Clang and LLVM 23.1.5",
            ));
        }
        Ok(Self {
            cxx,
            cxx_version,
            config,
            opt,
            opt_version,
        })
    }
}

/// Read compiler flags from a qualified LLVM configuration response
///
/// # Errors
/// Returns an error if the version differs or the response has no flags
pub fn compiler_config_flags(output: &str) -> io::Result<Vec<String>> {
    let mut tokens = output.split_whitespace();
    if tokens.next() != Some("23.1.5") {
        return Err(io::Error::other("Compiler observer LLVM version changed"));
    }
    let flags: Vec<String> = tokens.map(str::to_owned).collect();
    if flags.is_empty() {
        return Err(io::Error::other("Compiler observer flags are unavailable"));
    }
    Ok(flags)
}
