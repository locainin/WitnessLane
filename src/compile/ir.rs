// Emits original C/Rust LLVM IR units and assembles the per-unit observer environment

use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::process::Limits;

use super::c_preflight;
use super::command::{FailureOutput, run_compiler_command};
use super::process_provider;
use super::{Builder, CompilerTools, RESEARCH_BUILD_ROOT};

#[derive(serde::Serialize)]
pub struct CompilerUnitIdentity {
    #[serde(rename = "sourceSha256")]
    pub(crate) source: String,
    #[serde(rename = "irSha256")]
    pub(crate) ir: String,
    #[serde(rename = "compilerSha256")]
    pub(crate) compiler: String,
    #[serde(rename = "driverSha256", skip_serializing_if = "Option::is_none")]
    pub(crate) driver: Option<String>,
}

#[derive(Default)]
pub struct CompilerUnits {
    pub(crate) c: Option<CompilerUnitIdentity>,
    pub(crate) rust: Option<CompilerUnitIdentity>,
}

pub struct MixedCompilerUnits<'a> {
    pub(crate) c: &'a CompilerUnitIdentity,
    pub(crate) rust: &'a CompilerUnitIdentity,
}

struct PendingCompilerUnit {
    source: String,
    compiler: String,
    driver: Option<String>,
}

impl PendingCompilerUnit {
    fn finish(self, ir: &Path) -> io::Result<CompilerUnitIdentity> {
        Ok(CompilerUnitIdentity {
            source: self.source,
            ir: c_preflight::file_digest(ir, 8 * 1024 * 1024)?.0,
            compiler: self.compiler,
            driver: self.driver,
        })
    }
}

pub(super) struct ObserveContext<'a> {
    pub(super) host: &'a str,
    pub(super) has_c: bool,
    pub(super) has_rust: bool,
    pub(super) mixed: bool,
    pub(super) focus: &'a Value,
    pub(super) adapted: &'a Value,
    pub(super) tools: &'a CompilerTools,
    pub(super) plugin_path: &'a Path,
    pub(super) rust_mutex_driver: Option<&'a (PathBuf, String)>,
    pub(super) mixed_units: Option<&'a MixedCompilerUnits<'a>>,
    pub(super) c_source_sha256: Option<&'a str>,
}

type AuditCommand = Vec<String>;
type IrCommand = (PathBuf, Vec<String>, Vec<(&'static str, String)>);

fn process_profile_digest() -> &'static str {
    static PROFILE_DIGEST: OnceLock<String> = OnceLock::new();
    PROFILE_DIGEST
        .get_or_init(|| format!("{:x}", Sha256::digest(process_provider::PROFILE.as_bytes())))
}

fn compiler_focus(focus: &Value, language: &str) -> io::Result<String> {
    match focus["kind"].as_str() {
        None | Some("all") => Ok("all".into()),
        Some("atomic") => Ok("atomic".into()),
        Some("source-lines") => {
            let lines = focus["lines"][language]
                .as_array()
                .ok_or_else(|| io::Error::other("Invalid compiler focus lines"))?;
            let formatted: Vec<String> = lines
                .iter()
                .map(|line| {
                    line.as_u64()
                        .map(|value| value.to_string())
                        .ok_or_else(|| io::Error::other("Invalid compiler focus line"))
                })
                .collect::<io::Result<_>>()?;
            Ok(format!("source-lines:{}", formatted.join(",")))
        }
        Some(_) => Err(io::Error::other("Unsupported compiler focus")),
    }
}

fn run_ir_command(directory: &Path, spec: IrCommand) -> io::Result<Vec<String>> {
    let (program, args, env) = spec;
    let limits = Limits {
        deadline: Duration::from_secs(120),
        output_bytes: 65_536,
    };
    run_compiler_command(
        directory,
        &program,
        args,
        &env,
        limits,
        65_536,
        FailureOutput::Combined,
    )
    .map(|(audit, _, _)| audit)
}

fn run_ir_pair(
    directory: &Path,
    c_spec: Option<IrCommand>,
    rust_spec: Option<IrCommand>,
) -> io::Result<(Option<AuditCommand>, Option<AuditCommand>)> {
    match (c_spec, rust_spec) {
        (Some(c), Some(rust)) => std::thread::scope(|scope| {
            let c_handle = scope.spawn(|| run_ir_command(directory, c));
            let rust_handle = scope.spawn(|| run_ir_command(directory, rust));
            let c_audit = c_handle
                .join()
                .map_err(|_| io::Error::other("C IR worker panicked"))??;
            let rust_audit = rust_handle
                .join()
                .map_err(|_| io::Error::other("Rust IR worker panicked"))??;
            Ok((Some(c_audit), Some(rust_audit)))
        }),
        (Some(c), None) => Ok((Some(run_ir_command(directory, c)?), None)),
        (None, Some(rust)) => Ok((None, Some(run_ir_command(directory, rust)?))),
        (None, None) => Ok((None, None)),
    }
}

impl Builder<'_> {
    fn snapshot_compiler_unit(
        &self,
        source: &str,
        compiler: &Path,
        driver: Option<&Path>,
    ) -> io::Result<PendingCompilerUnit> {
        Ok(PendingCompilerUnit {
            source: c_preflight::file_digest(&self.directory.join(source), 2_097_152)?.0,
            compiler: c_preflight::file_digest(compiler, c_preflight::MAX_COMPILER_BYTES)?.0,
            driver: driver
                .map(|path| {
                    c_preflight::file_digest(path, c_preflight::MAX_COMPILER_BYTES)
                        .map(|value| value.0)
                })
                .transpose()?,
        })
    }

    fn prepare_c_ir_spec(&self) -> io::Result<IrCommand> {
        self.verify_c_preflight(false)?;
        let (mut args, source_input) = self.c_observer_input()?;
        args.extend([
            "-S".into(),
            "-emit-llvm".into(),
            source_input,
            "-o".into(),
            self.path("c.ll"),
        ]);
        Ok((self.toolchain.clang.clone(), args, Vec::new()))
    }

    pub(super) fn rust_source_args(
        &self,
        source: &str,
        crate_name: &str,
        crate_type: &str,
        extra: &[&str],
        output: String,
    ) -> io::Result<Vec<String>> {
        let mut args = self.rust_flags();
        if let Some(mapping) = self.source_path_mapping("source.rs", source)? {
            args.extend([
                "--remap-path-prefix".into(),
                mapping,
                if self.research_debug_paths {
                    "--remap-path-scope=macro,debuginfo,object"
                } else {
                    "--remap-path-scope=macro"
                }
                .into(),
            ]);
        }
        args.extend([
            "-C".into(),
            "opt-level=0".into(),
            "-C".into(),
            "codegen-units=1".into(),
        ]);
        args.extend(extra.iter().map(|flag| (*flag).to_owned()));
        args.extend([
            "--crate-name".into(),
            crate_name.to_owned(),
            "--crate-type".into(),
            crate_type.to_owned(),
            "--extern".into(),
            format!("witness_runtime={}", self.path("libwitness_runtime.rlib")),
            source.to_owned(),
            "-o".into(),
            output,
        ]);
        Ok(args)
    }

    fn prepare_rust_ir_spec(
        &self,
        host: &str,
        crate_name: &str,
        rust_mutex_driver: Option<&(PathBuf, String)>,
    ) -> io::Result<IrCommand> {
        let source = self.path("source.rs");
        let args = self.rust_source_args(
            &source,
            crate_name,
            if host == "rust" { "bin" } else { "lib" },
            &["--emit", "llvm-ir"],
            self.path("rust.ll"),
        )?;
        let (program, env) = if let Some((driver, library)) = rust_mutex_driver {
            (
                driver.clone(),
                vec![
                    ("WL_OBSERVER_SOURCE", source),
                    ("WL_RUST_MUTEX_SITES", self.path("rust-mutex-sites.jsonl")),
                    ("LD_LIBRARY_PATH", library.clone()),
                ],
            )
        } else {
            (self.toolchain.rustc.clone(), Vec::new())
        };
        Ok((program, args, env))
    }

    pub(super) fn emit_original_ir(
        &mut self,
        host: &str,
        has_c: bool,
        has_rust: bool,
        crate_name: &str,
        rust_mutex_driver: Option<&(PathBuf, String)>,
    ) -> io::Result<CompilerUnits> {
        let c_before = has_c
            .then(|| self.snapshot_compiler_unit("source.c", &self.toolchain.clang, None))
            .transpose()?;
        let rust_before = has_rust
            .then(|| {
                self.snapshot_compiler_unit(
                    "source.rs",
                    &self.toolchain.rustc,
                    rust_mutex_driver.map(|(path, _)| path.as_path()),
                )
            })
            .transpose()?;
        let c_spec = has_c.then(|| self.prepare_c_ir_spec()).transpose()?;
        let rust_spec = has_rust
            .then(|| self.prepare_rust_ir_spec(host, crate_name, rust_mutex_driver))
            .transpose()?;
        let (c_audit, rust_audit) = run_ir_pair(self.directory, c_spec, rust_spec)?;
        if let Some(audit) = c_audit {
            self.commands.push(audit);
            self.verify_c_preflight(false)?;
        }
        if let Some(audit) = rust_audit {
            self.commands.push(audit);
        }
        Ok(CompilerUnits {
            c: c_before
                .map(|unit| unit.finish(&self.directory.join("c.ll")))
                .transpose()?,
            rust: rust_before
                .map(|unit| unit.finish(&self.directory.join("rust.ll")))
                .transpose()?,
        })
    }

    fn push_c_preflight_env(
        &self,
        environment: &mut Vec<(&'static str, String)>,
    ) -> io::Result<()> {
        let Some(identity) = &self.c_preflight else {
            return Ok(());
        };
        environment.push(("WL_OBSERVER_NAKED_BASELINE", self.path("c-preflight.ll")));
        environment.push((
            "WL_OBSERVER_NAKED_RECEIPT",
            self.path("c-preflight-naked.txt"),
        ));
        environment.push((
            "WL_OBSERVER_NAKED_BASELINE_SHA256",
            identity
                .baseline_sha256
                .clone()
                .ok_or_else(|| io::Error::other("C preflight baseline is missing"))?,
        ));
        environment.push((
            "WL_OBSERVER_NAKED_RECEIPT_SHA256",
            identity
                .naked_receipt_sha256
                .clone()
                .ok_or_else(|| io::Error::other("C preflight receipt is missing"))?,
        ));
        Ok(())
    }

    fn push_peer_and_rust_env(
        &self,
        language: &str,
        ctx: &ObserveContext<'_>,
        environment: &mut Vec<(&'static str, String)>,
    ) -> io::Result<()> {
        if ctx.has_c && ctx.has_rust {
            let peer = if language == "c" { "rust.ll" } else { "c.ll" };
            environment.push((
                "WL_OBSERVER_PEER_IR",
                std::path::absolute(self.directory.join(peer))?
                    .to_string_lossy()
                    .into_owned(),
            ));
            if let Some(units) = ctx.mixed_units {
                let (local, other) = if language == "c" {
                    (&units.c, &units.rust)
                } else {
                    (&units.rust, &units.c)
                };
                environment.push(("WL_PROCESS_MIXED", "1".into()));
                environment.push(("WL_PROCESS_UNIT_IR_SHA256", local.ir.clone()));
                environment.push(("WL_PROCESS_PEER_IR_SHA256", other.ir.clone()));
            }
        }
        if ctx.has_rust {
            environment.push((
                "WL_OBSERVER_RUNTIME_IR",
                std::path::absolute(self.directory.join("witness_runtime.ll"))?
                    .to_string_lossy()
                    .into_owned(),
            ));
        }
        if language == "rust" {
            if ctx.rust_mutex_driver.is_some() {
                environment.push(("WL_RUST_MUTEX_SITES", self.path("rust-mutex-sites.jsonl")));
                // A mixed Rust entry needs an inert proof for the compiled C companion
                if !ctx.has_c
                    || (ctx.host == "rust"
                        && self.profile == crate::toolchain::CaptureProfile::Observe)
                {
                    environment.push(("WL_RUST_PTHREAD_CUSTODY", "1".into()));
                    if ctx.has_c {
                        environment.push(("WL_RUST_INERT_C_IR", self.path("c.observed.ll")));
                    }
                }
            } else {
                environment.push(("WL_RUST_MUTEX_UNAVAILABLE", "1".into()));
            }
        }
        Ok(())
    }

    pub(super) fn unit_observer_env(
        &self,
        language: &str,
        source: &str,
        inventory: &str,
        ctx: &ObserveContext<'_>,
    ) -> io::Result<(Vec<(&'static str, String)>, &'static str)> {
        let mut environment = vec![
            ("WL_OBSERVER_SOURCE", source.to_owned()),
            ("WL_OBSERVER_LANGUAGE", language.into()),
            ("WL_OBSERVER_MODE", "memory".into()),
            ("WL_OBSERVER_FOCUS", compiler_focus(ctx.focus, language)?),
            ("WL_OBSERVER_INVENTORY", inventory.to_owned()),
        ];
        if language == "c" || ctx.mixed {
            environment.push((
                "WL_PROCESS_SUMMARY",
                self.path("process-provider-effects.json"),
            ));
            environment.push((
                "WL_PROCESS_SUMMARY_SHA256",
                process_profile_digest().to_owned(),
            ));
        }
        if self.research_debug_paths {
            let debug_source = if language == "c" {
                format!("{RESEARCH_BUILD_ROOT}/source.c")
            } else {
                // Rust records the authored relative name with an empty debug directory
                format!(
                    "/{}",
                    self.source_name
                        .expect("research source was checked")
                        .display()
                )
            };
            environment.push(("WL_OBSERVER_DEBUG_SOURCE", debug_source));
        }
        if language == "c" {
            self.push_c_preflight_env(&mut environment)?;
        }
        self.push_peer_and_rust_env(language, ctx, &mut environment)?;
        if !ctx.has_rust && self.profile == crate::toolchain::CaptureProfile::Observe {
            environment.push(("WL_OBSERVER_C_THREAD_PROFILE", "1".into()));
        }
        if self.profile == crate::toolchain::CaptureProfile::Observe {
            environment.push((
                "WL_OBSERVER_THREAD_HANDOFF_PROFILE",
                if ctx.has_rust { "mixed" } else { "single" }.into(),
            ));
        }
        let pipeline = self.configure_unit_pipeline(language, ctx.adapted, &mut environment)?;
        Ok((environment, pipeline))
    }

    fn configure_unit_pipeline(
        &self,
        language: &str,
        adapted: &Value,
        environment: &mut Vec<(&'static str, String)>,
    ) -> io::Result<&'static str> {
        if language != "c" {
            return Ok("-passes=wl-observe");
        }
        if let Some(assertions) = adapted["assertions"]
            .as_array()
            .filter(|sites| !sites.is_empty())
        {
            let invalid = || io::Error::other("Invalid assertion location from the source planner");
            let mut encoded = Vec::with_capacity(assertions.len());
            for site in assertions {
                let line = site["line"].as_u64().ok_or_else(invalid)?;
                let column = site["column"].as_u64().ok_or_else(invalid)?;
                let offset = site["siteId"]
                    .as_str()
                    .and_then(|id| id.strip_prefix("g-c-assert-"))
                    .and_then(|id| id.parse::<u64>().ok())
                    .ok_or_else(invalid)?;
                encoded.push(format!("{line}:{column}:{offset}"));
            }
            environment.push(("WL_ASSERT_SITES", encoded.join(",")));
        }
        Ok(match self.profile {
            crate::toolchain::CaptureProfile::ObserveTsan => {
                "-passes=wl-observe,tsan-module,function(tsan)"
            }
            crate::toolchain::CaptureProfile::Observe => "-passes=wl-observe",
        })
    }
}
