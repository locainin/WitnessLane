// Builds C and Rust units with the configured observation tools
// Stages recorder helpers and records the compiler commands
// Reports compiler failures with bounded diagnostic output

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use crate::toolchain::{TARGET, Toolchain};

const RESEARCH_BUILD_ROOT: &str = "/witnesslane/build";
const RESEARCH_RUST_ROOT: &str = "/witnesslane/rust";
#[path = "compile/assets.rs"]
mod assets;
#[path = "compile/c_adapted_preflight.rs"]
mod c_adapted_preflight;
#[path = "compile/c_filename_comparison.rs"]
mod c_filename_comparison;
#[path = "compile/c_preflight.rs"]
mod c_preflight;
#[path = "compile/c_preflight_build.rs"]
mod c_preflight_build;
#[path = "compile/cache.rs"]
mod cache;
#[path = "compile/command.rs"]
mod command;
#[path = "compile/helpers.rs"]
mod helpers;
#[path = "compile/ir.rs"]
mod ir;
#[path = "compile/launch_link.rs"]
mod launch_link;
#[path = "compile/link_audit.rs"]
mod link_audit;
#[path = "compile/plugin.rs"]
mod plugin;
#[path = "compile/process_provider.rs"]
mod process_provider;
#[path = "compile/target.rs"]
mod target;
#[path = "compile/tooling.rs"]
mod tooling;

pub use assets::{asset_digests, compiler_bridge_snapshot, compiler_pass_snapshot};
pub use tooling::compiler_config_flags;

fn rust_uses_filename(source: &str) -> bool {
    // These operations can expose the filename or a caller's source location
    const NAMES: &[&str] = &[
        "file",
        "caller",
        "location",
        "track_caller",
        "set_hook",
        "take_hook",
        "update_hook",
        "panic",
        "assert",
        "assert_eq",
        "assert_ne",
        "debug_assert",
        "debug_assert_eq",
        "debug_assert_ne",
        "unwrap",
        "unwrap_err",
        "expect",
        "expect_err",
    ];
    let macro_argument = source.contains("macro_rules")
        && source
            .split(|ch: char| ch != '_' && !ch.is_alphanumeric())
            .any(|word| NAMES.contains(&word));
    macro_argument
        || NAMES.iter().any(|name| {
            source.match_indices(name).any(|(offset, _)| {
                let before = source[..offset].chars().next_back();
                let after = &source[offset + name.len()..];
                let identifier = |ch: char| ch == '_' || ch.is_alphanumeric();
                if before.is_some_and(identifier) || after.chars().next().is_some_and(identifier) {
                    return false;
                }
                let next = after.trim_start();
                next.starts_with('!')
                    || next.starts_with('(')
                    || next.starts_with(']')
                    || next
                        .strip_prefix("as")
                        .is_some_and(|rest| rest.chars().next().is_some_and(char::is_whitespace))
            })
        })
}

pub struct CompilerTools {
    cxx: PathBuf,
    cxx_version: String,
    config: PathBuf,
    opt: PathBuf,
    opt_version: String,
}
#[derive(Default)]
pub struct ObserverArtifacts {
    files: HashMap<String, Vec<u8>>,
    frozen: bool,
}

pub struct Builder<'a> {
    toolchain: &'a Toolchain,
    directory: &'a Path,
    profile: crate::toolchain::CaptureProfile,
    observer_cache: Option<PathBuf>,
    observer_artifacts: Option<&'a mut ObserverArtifacts>,
    source_name: Option<&'a Path>,
    research_debug_paths: bool,
    c_preflight: Option<CPreflightIdentity>,
    compiler_units: target::CompilerUnits,
    observer_tool_identities: Option<serde_json::Value>,
    auxiliary_units: Vec<helpers::AuxiliaryBuildUnit>,
    linker_auditor: Option<PathBuf>,
    link_audit: Option<link_audit::LinkAuditSession>,
    launch_link: Option<launch_link::Recipe>,
    runtime_effects_outputs: Vec<serde_json::Value>,
    pub(crate) mixed_coverage_gap: Option<String>,
    pub commands: Vec<Vec<String>>,
}

struct CPreflightIdentity {
    source_sha256: String,
    compiler_sha256: String,
    invocation_sha256: String,
    dependencies_sha256: String,
    dependencies: Vec<PathBuf>,
    dependency_artifacts: Option<c_preflight::DependencyArtifacts>,
    baseline_sha256: Option<String>,
    naked_receipt_sha256: Option<String>,
    adapted: Option<AdaptedFilenameIdentity>,
}

struct AdaptedFilenameIdentity {
    source_sha256: String,
    dependencies: Vec<PathBuf>,
    dependency_artifacts: c_preflight::DependencyArtifacts,
}

impl<'a> Builder<'a> {
    #[must_use]
    pub fn with_profile(
        toolchain: &'a Toolchain,
        directory: &'a Path,
        profile: crate::toolchain::CaptureProfile,
    ) -> Self {
        let observer_cache = crate::private::cache_root()
            .ok()
            .map(|root| root.join("witnesslane").join("observer"));
        Self {
            toolchain,
            directory,
            profile,
            observer_cache,
            observer_artifacts: None,
            source_name: None,
            research_debug_paths: false,
            c_preflight: None,
            compiler_units: target::CompilerUnits::default(),
            observer_tool_identities: None,
            auxiliary_units: Vec::new(),
            linker_auditor: None,
            link_audit: None,
            launch_link: None,
            runtime_effects_outputs: Vec::new(),
            mixed_coverage_gap: None,
            commands: Vec::new(),
        }
    }

    #[must_use]
    pub fn with_observer_cache(mut self, directory: PathBuf) -> Self {
        self.observer_cache = Some(directory);
        self
    }

    /// Uses a private linker auditor when mixed peer calls need a final link
    #[must_use]
    pub fn with_linker_auditor(mut self, executable: PathBuf) -> Self {
        self.linker_auditor = Some(executable);
        self
    }

    #[must_use]
    pub const fn with_observer_artifacts(mut self, artifacts: &'a mut ObserverArtifacts) -> Self {
        self.observer_artifacts = Some(artifacts);
        self
    }

    #[must_use]
    pub const fn with_source_name(mut self, source: &'a Path) -> Self {
        self.source_name = Some(source);
        self
    }

    /// Enable stable paths in research build debug information
    ///
    /// # Errors
    /// Returns an error if the source name or build paths cannot be mapped safely
    pub fn with_research_debug_paths(mut self) -> io::Result<Self> {
        // A relative authored name keeps observable filename macros unchanged
        let source = self
            .source_name
            .ok_or_else(|| io::Error::other("Research source name is missing"))?;
        if source.as_os_str().is_empty()
            || source
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
            || source.to_str().is_none_or(|name| name.contains('='))
            || !self.directory.is_absolute()
            || self.directory.canonicalize()? != self.directory
            || self
                .directory
                .to_str()
                .is_none_or(|path| path.contains('='))
            || (!self.toolchain.sysroot.as_os_str().is_empty()
                && self
                    .toolchain
                    .sysroot
                    .to_str()
                    .is_none_or(|path| path.contains('=')))
        {
            return Err(io::Error::other(
                "Research builds require a relative source name and canonical paths",
            ));
        }
        self.research_debug_paths = true;
        Ok(self)
    }

    pub(crate) const fn freeze_observer_artifacts(&mut self) {
        if let Some(artifacts) = &mut self.observer_artifacts {
            artifacts.freeze();
        }
    }

    /// Stage the embedded helper sources in the build directory
    ///
    /// # Errors
    /// Returns an error if an embedded helper cannot be written
    pub fn stage_helpers(&self) -> io::Result<()> {
        assets::stage(self.directory)
    }

    fn path(&self, name: &str) -> String {
        self.directory.join(name).to_string_lossy().into_owned()
    }

    fn source_path_mapping(&self, name: &str, input: &str) -> io::Result<Option<String>> {
        let Some(source) = self.source_name else {
            return Ok(None);
        };
        let source = source.to_str().ok_or_else(|| {
            io::Error::other("Source path must be UTF-8 for compiler location mapping")
        })?;
        if name == "source.rs" && source.contains('=') {
            let text = fs::read_to_string(self.directory.join(name))?;
            if rust_uses_filename(&text) {
                return Err(io::Error::other(
                    "cannot preserve the authored Rust filename when its path contains '='; rename or move the source",
                ));
            }
            eprintln!(
                "Rust filename remapping is unavailable for a source path containing '='; external macros may report the generated filename."
            );
            return Ok(None);
        }
        Ok(Some(format!("{input}={source}")))
    }

    fn c_flags(&self) -> Vec<String> {
        let mut flags: Vec<String> = [
            "-std=c11",
            "-g",
            "-O1",
            "-pthread",
            "-fno-omit-frame-pointer",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        if self.research_debug_paths {
            flags.push(format!(
                "-fdebug-prefix-map={}={RESEARCH_BUILD_ROOT}",
                self.directory.display()
            ));
            flags.push(format!("-fdebug-compilation-dir={RESEARCH_BUILD_ROOT}"));
        }
        if self.profile == crate::toolchain::CaptureProfile::ObserveTsan {
            flags.push("-fsanitize=thread".into());
        } else {
            flags.push("-DWL_LINK_WRAP_PTHREAD".into());
            flags.push("-DWL_LINK_WRAP_MALLOC".into());
        }
        flags
    }

    fn rust_flags(&self) -> Vec<String> {
        let mut flags = vec![
            "--edition=2024".into(),
            format!("--sysroot={}", self.toolchain.sysroot.display()),
            format!("--target={TARGET}"),
            "-g".into(),
            "-C".into(),
            "opt-level=1".into(),
            "-C".into(),
            "force-frame-pointers=yes".into(),
            format!("-Clinker={}", self.toolchain.clang.display()),
        ];
        if self.research_debug_paths {
            flags.extend([
                format!(
                    "--remap-path-prefix={}={RESEARCH_RUST_ROOT}",
                    self.toolchain.sysroot.display()
                ),
                format!(
                    "--remap-path-prefix={}={RESEARCH_BUILD_ROOT}",
                    self.directory.display()
                ),
            ]);
        }
        if self.profile == crate::toolchain::CaptureProfile::ObserveTsan {
            flags.extend(["-Zsanitizer=thread".into(), "-Zexternal-clangrt".into()]);
        }
        flags
    }
}
