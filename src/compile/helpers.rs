// Builds the native recorder helpers and Rust compiler-side support tools
// Preserves crate metadata needed when the observed Rust unit owns allocation

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::time::Duration;

use crate::process::Limits;
use crate::toolchain::TARGET;

use super::Builder;
use super::c_preflight;
use super::cache::{cache_key, file_digest};
use super::command::{FailureOutput, run_compiler_command};
use super::tooling::find_tool;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuxiliaryBuildUnit {
    role: &'static str,
    source_sha256: String,
    ir_sha256: Option<String>,
    object_sha256: Option<String>,
    archive_sha256: Option<String>,
    compiler_sha256: String,
    command_indexes: Vec<usize>,
    #[serde(skip)]
    source: &'static str,
    #[serde(skip)]
    ir: &'static str,
    #[serde(skip)]
    artifact: &'static str,
    #[serde(skip)]
    compiler: PathBuf,
}

fn digest(path: &std::path::Path, limit: u64) -> io::Result<String> {
    Ok(c_preflight::file_digest(path, limit)?.0)
}

fn compile_c_helper(
    directory: &std::path::Path,
    clang: &std::path::Path,
    c_flags: &[String],
    dir_path: &str,
    clang_sha256: &str,
    spec: (&'static str, &'static str, &'static str, &'static str),
) -> io::Result<(Vec<Vec<String>>, AuxiliaryBuildUnit)> {
    let (role, source, ir, object) = spec;
    let source_sha256 = digest(&directory.join(source), 2 * 1024 * 1024)?;
    let mut first_args = c_flags.to_vec();
    first_args.extend([
        "-I".into(),
        dir_path.to_owned(),
        "-S".into(),
        "-emit-llvm".into(),
        directory.join(source).to_string_lossy().into_owned(),
        "-o".into(),
        directory.join(ir).to_string_lossy().into_owned(),
    ]);
    let limits = Limits {
        deadline: Duration::from_secs(120),
        output_bytes: 65_536,
    };
    let (first_audit, _, _) = run_compiler_command(
        directory,
        clang,
        first_args,
        &[],
        limits,
        65_536,
        FailureOutput::Combined,
    )?;
    let ir_sha256 = digest(&directory.join(ir), 32 * 1024 * 1024)?;
    let second_args = vec![
        "-c".into(),
        "-x".into(),
        "ir".into(),
        directory.join(ir).to_string_lossy().into_owned(),
        "-o".into(),
        directory.join(object).to_string_lossy().into_owned(),
    ];
    let (second_audit, _, _) = run_compiler_command(
        directory,
        clang,
        second_args,
        &[],
        limits,
        65_536,
        FailureOutput::Combined,
    )?;
    let object_sha256 = digest(&directory.join(object), 32 * 1024 * 1024)?;
    Ok((
        vec![first_audit, second_audit],
        AuxiliaryBuildUnit {
            role,
            source_sha256,
            ir_sha256: Some(ir_sha256),
            object_sha256: Some(object_sha256),
            archive_sha256: None,
            compiler_sha256: clang_sha256.to_owned(),
            command_indexes: Vec::new(),
            source,
            ir,
            artifact: object,
            compiler: clang.to_path_buf(),
        },
    ))
}

fn compile_rust_runtime(
    directory: &std::path::Path,
    compiler: &std::path::Path,
    flags: &[String],
    dir_path: &str,
) -> io::Result<(Vec<String>, AuxiliaryBuildUnit)> {
    let source_sha256 = digest(&directory.join("witness.rs"), 2 * 1024 * 1024)?;
    let compiler_sha256 = digest(compiler, c_preflight::MAX_COMPILER_BYTES)?;
    let mut args = flags.to_vec();
    args.extend([
        // Keep runtime IR in the form checked by the pointer proof
        "-C".into(),
        "opt-level=0".into(),
        "-C".into(),
        "codegen-units=1".into(),
        "--crate-name".into(),
        "witness_runtime".into(),
        "--crate-type=rlib".into(),
        directory.join("witness.rs").to_string_lossy().into_owned(),
        "--emit".into(),
        "link,llvm-ir".into(),
        "--out-dir".into(),
        dir_path.to_owned(),
    ]);
    let (audit, _, _) = run_compiler_command(
        directory,
        compiler,
        args,
        &[],
        Limits {
            deadline: Duration::from_secs(120),
            output_bytes: 65_536,
        },
        65_536,
        FailureOutput::Combined,
    )?;
    Ok((
        audit,
        AuxiliaryBuildUnit {
            role: "rust-runtime",
            source_sha256,
            ir_sha256: Some(digest(
                &directory.join("witness_runtime.ll"),
                32 * 1024 * 1024,
            )?),
            object_sha256: None,
            archive_sha256: Some(digest(
                &directory.join("libwitness_runtime.rlib"),
                32 * 1024 * 1024,
            )?),
            compiler_sha256,
            command_indexes: Vec::new(),
            source: "witness.rs",
            ir: "witness_runtime.ll",
            artifact: "libwitness_runtime.rlib",
            compiler: compiler.to_path_buf(),
        },
    ))
}

impl Builder<'_> {
    pub(crate) fn auxiliary_units(&self) -> Vec<&AuxiliaryBuildUnit> {
        let mut units: Vec<_> = self.auxiliary_units.iter().collect();
        units.sort_by_key(|unit| unit.role);
        units
    }

    pub(crate) fn runtime_effects_outputs(&self) -> &[serde_json::Value] {
        &self.runtime_effects_outputs
    }

    pub(super) fn collect_runtime_effects(
        &mut self,
        opt: &std::path::Path,
        plugin: &std::path::Path,
    ) -> io::Result<()> {
        self.runtime_effects_outputs.clear();
        // Every helper needs an IR identity before its effects can be recorded
        let units: Vec<_> = self
            .auxiliary_units()
            .into_iter()
            .map(|unit| {
                let hash = unit
                    .ir_sha256
                    .as_ref()
                    .ok_or_else(|| io::Error::other("Runtime IR identity is missing"))?;
                Ok((unit.role, unit.ir, hash.clone()))
            })
            .collect::<io::Result<_>>()?;
        let directory = self.directory;
        let plugin_text = plugin.to_string_lossy().into_owned();
        let results: Vec<(Vec<String>, &'static str, Vec<u8>)> = std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(units.len());
            for (role, ir, hash) in units {
                let plugin_text = plugin_text.clone();
                handles.push(scope.spawn(
                    move || -> io::Result<(Vec<String>, &'static str, Vec<u8>)> {
                        let input = std::path::absolute(directory.join(ir))?;
                        let output = std::path::absolute(directory.join(format!("{ir}.effects")))?;
                        let args = vec![
                            "-load-pass-plugin".into(),
                            plugin_text,
                            "-passes=wl-runtime-effects".into(),
                            "-verify-each".into(),
                            "-disable-output".into(),
                            input.to_string_lossy().into_owned(),
                        ];
                        let env = [
                            ("WL_RUNTIME_IR_SHA256", hash),
                            (
                                "WL_RUNTIME_INVENTORY",
                                output.to_string_lossy().into_owned(),
                            ),
                        ];
                        let (audit, _, _) = run_compiler_command(
                            directory,
                            opt,
                            args,
                            &env,
                            Limits {
                                deadline: Duration::from_secs(120),
                                output_bytes: 65_536,
                            },
                            65_536,
                            FailureOutput::Combined,
                        )?;
                        let bytes = crate::private::read_bounded_regular(&output, 2 * 1024 * 1024)?;
                        Ok((audit, role, bytes))
                    },
                ));
            }
            handles
                .into_iter()
                .map(|handle| {
                    handle
                        .join()
                        .map_err(|_| io::Error::other("Runtime effects worker panicked"))?
                })
                .collect::<io::Result<_>>()
        })?;
        let mut total = 0usize;
        for (audit, role, bytes) in results {
            self.commands.push(audit);
            total += bytes.len();
            if total > 2_097_152 {
                return Err(io::Error::other(
                    "Runtime effect inventory exceeds its limit",
                ));
            }
            self.runtime_effects_outputs.push(serde_json::json!({
                "role": role, "text": String::from_utf8(bytes).map_err(io::Error::other)?
            }));
        }
        Ok(())
    }

    pub(super) fn build_native_auxiliary(
        &mut self,
        role: &'static str,
        source: &'static str,
        ir: &'static str,
        object: &'static str,
    ) -> io::Result<()> {
        let clang_sha256 = digest(&self.toolchain.clang, c_preflight::MAX_COMPILER_BYTES)?;
        let c_flags = self.c_flags();
        let dir_path = self.path("");
        let (audits, mut unit) = compile_c_helper(
            self.directory,
            &self.toolchain.clang,
            &c_flags,
            &dir_path,
            &clang_sha256,
            (role, source, ir, object),
        )?;
        let start = self.commands.len();
        self.commands.extend(audits);
        unit.command_indexes = (start..self.commands.len()).collect();
        self.auxiliary_units.push(unit);
        Ok(())
    }

    pub(super) fn verify_auxiliary(&self) -> io::Result<()> {
        // A changed input cannot share the earlier helper build identity
        let mut compiler_digests: HashMap<&std::path::Path, String> = HashMap::new();
        for unit in &self.auxiliary_units {
            let expected_artifact = unit.object_sha256.as_ref().or(unit.archive_sha256.as_ref());
            let compiler_sha256 =
                if let Some(cached) = compiler_digests.get(unit.compiler.as_path()) {
                    cached
                } else {
                    let computed = digest(&unit.compiler, c_preflight::MAX_COMPILER_BYTES)?;
                    compiler_digests
                        .entry(unit.compiler.as_path())
                        .or_insert(computed)
                };
            if digest(&self.directory.join(unit.source), 2 * 1024 * 1024)? != unit.source_sha256
                || Some(digest(&self.directory.join(unit.ir), 32 * 1024 * 1024)?) != unit.ir_sha256
                || Some(&digest(
                    &self.directory.join(unit.artifact),
                    32 * 1024 * 1024,
                )?) != expected_artifact
                || compiler_sha256 != &unit.compiler_sha256
            {
                return Err(io::Error::other(
                    "Runtime build inputs changed during observation",
                ));
            }
        }
        Ok(())
    }

    pub(super) fn rust_mutex_driver(&mut self) -> io::Result<Option<(PathBuf, String)>> {
        if !self.toolchain.has_rustc_dev()? {
            eprintln!(
                "Rust standard mutex observation is unavailable: install rustc-dev for the pinned nightly."
            );
            return Ok(None);
        }
        let root = self.toolchain.compiler_sysroot()?;
        let library = format!(
            "{}:{}",
            root.join("lib").display(),
            root.join("lib/rustlib").join(TARGET).join("lib").display()
        );
        let compiler_digest = file_digest(&self.toolchain.rustc)?;
        let driver_sources = [
            "rust-mutex-sites.rs",
            "rust-pthread-custody.rs",
            "rust-pthread-qsort.rs",
            "rust-pthread-uses.rs",
            "check.rs",
            "rust-mutex-sites-calls.rs",
            "rust-mutex-sites-operations.rs",
            "rust-mutex-sites-custody.rs",
            "rust-mutex-sites-inventory.rs",
            "rust-pthread-custody-hir.rs",
            "rust-pthread-custody-operations.rs",
            "rust-pthread-custody-storage.rs",
            "rust-pthread-custody-checks.rs",
            "rust-pthread-custody-lifecycle.rs",
            "rust-pthread-uses-type-content.rs",
            "rust-pthread-uses-calls.rs",
        ]
        .into_iter()
        .map(|name| crate::private::read_bounded_regular(&self.directory.join(name), 192 * 1024))
        .collect::<io::Result<Vec<_>>>()?;
        let mut args = vec![
            "--edition=2024".to_owned(),
            "-Dwarnings".to_owned(),
            "--cfg".to_owned(),
            "wl_check_sibling".to_owned(),
            "-C".to_owned(),
            "prefer-dynamic".to_owned(),
            format!("-Lnative={}", root.join("lib").display()),
        ];
        let flags_key = args.join("\0");
        let compiler_path = self.toolchain.rustc.to_string_lossy();
        let sysroot_path = root.to_string_lossy();
        let mut key_inputs: Vec<&[u8]> = vec![b"rust-mutex-driver-v3", flags_key.as_bytes()];
        // Every staged module must change the key when its contents change
        key_inputs.extend(driver_sources.iter().map(Vec::as_slice));
        key_inputs.extend([
            compiler_digest.as_slice(),
            compiler_path.as_bytes(),
            self.toolchain.rust_version.as_bytes(),
            sysroot_path.as_bytes(),
        ]);
        let key = cache_key(&key_inputs);
        if let Some(cached) = self.cached_artifact(&key, "rust-mutex-sites")? {
            return Ok(Some((cached, library)));
        }
        let _lock = self.lock_cache_bucket(&key);
        if let Some(cached) = self.cached_artifact(&key, "rust-mutex-sites")? {
            return Ok(Some((cached, library)));
        }
        let driver = self.directory.join("rust-mutex-sites");
        args.extend([
            self.path("rust-mutex-sites.rs"),
            "-o".into(),
            driver.to_string_lossy().into_owned(),
        ]);
        self.invoke_env(
            &self.toolchain.rustc.clone(),
            args,
            &[("LD_LIBRARY_PATH", library.clone())],
        )?;
        let published = self.built_artifact(&key, "rust-mutex-sites", driver)?;
        Ok(Some((published, library)))
    }

    /// Build the recorder helpers and any required Rust runtime
    ///
    /// # Errors
    /// Returns an error if a helper input, compiler, or build output fails validation
    pub fn helpers(&mut self, rust: bool) -> io::Result<()> {
        self.auxiliary_units.clear();
        let directory = self.directory;
        let clang = self.toolchain.clang.clone();
        let c_flags = self.c_flags();
        let dir_path = self.path("");
        let clang_sha256 = digest(&clang, c_preflight::MAX_COMPILER_BYTES)?;
        let c_specs = [
            ("recorder", "witness.c", "witness.ll", "recorder.o"),
            (
                "recorder-events",
                "witness-events.c",
                "witness-events.ll",
                "witness-events.o",
            ),
            ("transport", "transport.c", "transport.ll", "transport.o"),
            ("lock-probes", "locks.c", "locks.ll", "locks.o"),
            (
                "thread-probes",
                "lock-threads.c",
                "lock-threads.ll",
                "lock-threads.o",
            ),
            (
                "barrier-probes",
                "lock-barriers.c",
                "lock-barriers.ll",
                "lock-barriers.o",
            ),
        ];
        let rust_spec = rust.then(|| (self.toolchain.rustc.clone(), self.rust_flags()));
        let (c_results, rust_result) = std::thread::scope(|scope| {
            let mut c_handles = Vec::with_capacity(c_specs.len());
            for (role, source, ir, object) in c_specs {
                let clang = &clang;
                let c_flags = &c_flags;
                let dir_path = &dir_path;
                let clang_sha256 = &clang_sha256;
                c_handles.push(scope.spawn(move || {
                    compile_c_helper(
                        directory,
                        clang,
                        c_flags,
                        dir_path,
                        clang_sha256,
                        (role, source, ir, object),
                    )
                }));
            }
            let rust_handle = rust_spec.as_ref().map(|(compiler, flags)| {
                let dir_path = &dir_path;
                scope.spawn(move || compile_rust_runtime(directory, compiler, flags, dir_path))
            });
            let c_done = c_handles
                .into_iter()
                .map(|handle| {
                    handle
                        .join()
                        .map_err(|_| io::Error::other("Helper compiler worker panicked"))?
                })
                .collect::<io::Result<Vec<_>>>()?;
            let rust_done = rust_handle
                .map(|handle| {
                    handle
                        .join()
                        .map_err(|_| io::Error::other("Rust helper compiler worker panicked"))?
                })
                .transpose()?;
            Ok::<_, io::Error>((c_done, rust_done))
        })?;
        for (audits, mut unit) in c_results {
            let mut indexes = Vec::with_capacity(audits.len());
            for audit in audits {
                indexes.push(self.commands.len());
                self.commands.push(audit);
            }
            unit.command_indexes = indexes;
            self.auxiliary_units.push(unit);
        }
        if let Some((audit, mut unit)) = rust_result {
            let index = self.commands.len();
            self.commands.push(audit);
            unit.command_indexes = vec![index];
            self.auxiliary_units.push(unit);
        }
        Ok(())
    }

    pub(super) fn rust_crate_name(&mut self, host: &str) -> io::Result<String> {
        let Some(source) = self.source_name.filter(|_| host == "rust") else {
            return Ok("witness_compiler".into());
        };
        let Some(name) = source.file_name() else {
            return Ok("witness_compiler".into());
        };
        let identity = tempfile::Builder::new()
            .prefix("crate-identity-")
            .tempdir_in(self.directory)?;
        let input = identity.path().join(name);
        fs::copy(self.directory.join("source.rs"), &input)?;
        let result = self.invoke(
            &self.toolchain.rustc.clone(),
            vec![
                "--edition=2024".into(),
                "--print=crate-name".into(),
                input.to_string_lossy().into_owned(),
            ],
        );
        let result = match result {
            Ok(result) => result,
            Err(error) => {
                let message = error.to_string();
                if message.contains("invalid character") && message.contains("in crate name") {
                    // A filename without a valid Rust crate name has no default crate identity
                    return Ok("witness_compiler".into());
                }
                return Err(error);
            }
        };
        let name = result.trim();
        if name.is_empty()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            return Err(io::Error::other(
                "Rust compiler returned an invalid crate name",
            ));
        }
        Ok(name.to_owned())
    }

    pub(super) fn allocator_metadata(&mut self, crate_name: &str) -> io::Result<PathBuf> {
        let archive = self.directory.join("libwitness_compiler.rlib");
        let args = self.rust_source_args(
            &self.path("source.rs"),
            crate_name,
            "rlib",
            &["--cap-lints=allow"],
            archive.to_string_lossy().into_owned(),
        )?;
        self.invoke(&self.toolchain.rustc.clone(), args)?;
        let ar = find_tool("ar")?;
        let archive_name = archive.to_string_lossy().into_owned();
        let contents = self.invoke(&ar, vec!["t".into(), archive_name.clone()])?;
        let members: Vec<_> = contents.lines().collect();
        let object_prefix = format!("libwitness_compiler.{crate_name}.");
        let objects: Vec<_> = members
            .iter()
            .filter(|name| {
                name.strip_prefix(&object_prefix)
                    .and_then(|name| name.strip_suffix("-cgu.0.rcgu.o"))
                    .is_some_and(|hash| {
                        !hash.is_empty() && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                    })
            })
            .collect();
        if members.len() != 3
            || objects.len() != 1
            || !members.contains(&"lib.rmeta")
            || !members.contains(&"lib.rmeta-link")
        {
            return Err(io::Error::other(
                "Unsupported Rust allocator metadata archive",
            ));
        }
        // Keep the crate metadata while the observed object supplies the executable code
        self.invoke(
            &ar,
            vec!["d".into(), archive_name.clone(), (*objects[0]).to_owned()],
        )?;
        let retained = self.invoke(&ar, vec!["t".into(), archive_name])?;
        let members: Vec<_> = retained.lines().collect();
        if members.len() != 2
            || !members.contains(&"lib.rmeta")
            || !members.contains(&"lib.rmeta-link")
        {
            return Err(io::Error::other("Invalid Rust allocator metadata archive"));
        }
        Ok(archive)
    }
}
