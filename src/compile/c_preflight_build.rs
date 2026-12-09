// Builds and revalidates the semantic baseline for an authored C unit
// Binds later observer steps to the same source, compiler, inputs, and receipt

use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{
    Builder, CPreflightIdentity, RESEARCH_BUILD_ROOT, c_preflight, command::FailureOutput,
};
use crate::process::Limits;

impl Builder<'_> {
    pub(super) fn c_observer_input(&self) -> io::Result<(Vec<String>, String)> {
        let source = self.path("source.c");
        let input = if source.contains('=') {
            "source.c".to_owned()
        } else {
            source
        };
        let mut flags = self.c_flags();
        if let Some(mapping) = self.source_path_mapping("source.c", &input)? {
            flags.push(format!("-fmacro-prefix-map={mapping}"));
        }
        flags.extend([
            "-O0".into(),
            "-Xclang".into(),
            "-disable-llvm-passes".into(),
            "-I".into(),
            self.path(""),
        ]);
        Ok((flags, input))
    }

    pub(super) fn c_toolchain_root(&self) -> io::Result<PathBuf> {
        let compiler = self.toolchain.clang.canonicalize()?;
        compiler
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .ok_or_else(|| io::Error::other("Cannot locate the C compiler root"))
    }

    pub(super) fn c_baseline_input(&self) -> io::Result<(Vec<String>, String)> {
        let (mut flags, input) = self.c_observer_input()?;
        if let Some(dir) = self.directory.to_str().filter(|dir| !dir.contains('=')) {
            flags.push(format!("-fdebug-prefix-map={dir}=$WORK"));
        } else {
            // Clang splits -fdebug-prefix-map on the first '='; input is already relative "source.c"
            flags.push("-fdebug-compilation-dir=$WORK".into());
        }
        for (root, label) in [
            (self.c_toolchain_root()?, "$TOOLCHAIN"),
            (PathBuf::from("/usr/include"), "$SYSROOT/include"),
        ] {
            let root = root
                .to_str()
                .filter(|root| !root.contains('='))
                .ok_or_else(|| io::Error::other("C preflight debug path cannot contain '='"))?;
            flags.push(format!("-fdebug-prefix-map={root}={label}"));
        }
        Ok((flags, input))
    }

    fn c_invocation_descriptor(&self) -> io::Result<Vec<u8>> {
        let cwd = self
            .directory
            .to_str()
            .ok_or_else(|| io::Error::other("Compiler directory is not UTF-8"))?;
        let (flags, source) = self.c_observer_input()?;
        let mut command = vec!["$COMPILER/clang".to_owned()];
        let mut flags = flags.into_iter();
        while let Some(flag) = flags.next() {
            if flag == "-I" {
                let path = flags
                    .next()
                    .ok_or_else(|| io::Error::other("Missing C include path"))?;
                if Path::new(&path) != self.directory {
                    return Err(io::Error::other("Unexpected C include path"));
                }
                command.extend([flag, "$WORK".into()]);
            } else if let Some(mapping) = flag.strip_prefix("-fmacro-prefix-map=") {
                let prefix = format!("{source}=");
                let target = mapping
                    .strip_prefix(&prefix)
                    .ok_or_else(|| io::Error::other("Invalid C filename mapping"))?;
                let target = if let Ok(relative) = Path::new(target).strip_prefix(self.directory) {
                    format!(
                        "$WORK/{}",
                        relative
                            .to_str()
                            .ok_or_else(|| io::Error::other("Filename mapping is not UTF-8"))?
                    )
                } else {
                    target.to_owned()
                };
                command.push(format!("-fmacro-prefix-map=$WORK/source.c={target}"));
            } else if self.research_debug_paths
                && flag == format!("-fdebug-prefix-map={cwd}={RESEARCH_BUILD_ROOT}")
            {
                command.push(format!("-fdebug-prefix-map=$WORK={RESEARCH_BUILD_ROOT}"));
            } else {
                if flag.contains(cwd) {
                    return Err(io::Error::other("Unexpected C compiler path argument"));
                }
                command.push(flag);
            }
        }
        command.push("$WORK/source.c".into());
        let environment = [
            ["HOME", "$WORK"],
            ["LANG", "C"],
            ["PATH", "/usr/bin:/bin"],
            ["TMPDIR", "$WORK"],
        ];
        serde_json::to_vec(&("$WORK", environment, command)).map_err(io::Error::other)
    }

    fn c_invocation_digest(&self) -> io::Result<String> {
        Ok(format!(
            "{:x}",
            Sha256::digest(self.c_invocation_descriptor()?)
        ))
    }

    fn compare_baseline_filename(
        &mut self,
        clang: &Path,
        baseline: &str,
        baseline_input: &str,
        mut baseline_flags: Vec<String>,
    ) -> io::Result<Option<Value>> {
        if !self.source_name.is_some_and(Path::is_absolute) {
            return Ok(None);
        }
        let prefix = format!("-fmacro-prefix-map={baseline_input}=");
        let positions: Vec<usize> = baseline_flags
            .iter()
            .enumerate()
            .filter_map(|(index, value)| value.starts_with(&prefix).then_some(index))
            .collect();
        let [index] = positions.as_slice() else {
            return Ok(None);
        };
        baseline_flags[*index] = format!("{prefix}source.c");
        let candidate = self.invoke_env_bounded(
            clang,
            baseline_flags,
            &[],
            Limits {
                deadline: Duration::from_secs(30),
                output_bytes: 8 * 1024 * 1024,
            },
            65_536,
            FailureOutput::Stderr,
        );
        self.verify_c_preflight(true)?;
        match candidate {
            Ok((ir, _)) => Ok(c_preflight::canonical_baseline_ir(&ir, baseline_input)
                .ok()
                .map(|logical| {
                    serde_json::json!({
                        "version": 1,
                        "originalSha256": format!("{:x}", Sha256::digest(baseline.as_bytes())),
                        "logicalSha256": format!("{:x}", Sha256::digest(logical.as_bytes())),
                    })
                })),
            Err(error)
                if error.kind() == io::ErrorKind::Interrupted
                    || crate::process::cancellation_requested() =>
            {
                Err(error)
            }
            Err(_) => Ok(None),
        }
    }

    fn scan_c_preflight_ast(&mut self, clang: &Path, source: &Path) -> io::Result<String> {
        let source_sha256 = c_preflight::file_digest(source, crate::source::MAX_DOCUMENT_BYTES)?.0;
        let compiler_sha256 = c_preflight::file_digest(clang, c_preflight::MAX_COMPILER_BYTES)?.0;
        let invocation_sha256 = self.c_invocation_digest()?;
        let (mut scan, input) = self.c_observer_input()?;
        scan.extend([
            "-w".into(),
            "-M".into(),
            "-MT".into(),
            "wl-dependencies".into(),
            input,
        ]);
        let (raw, _) = self.invoke_env_bounded(
            clang,
            scan,
            &[],
            Limits {
                deadline: Duration::from_secs(30),
                output_bytes: 1024 * 1024,
            },
            65_536,
            FailureOutput::Stderr,
        )?;
        let dependencies = c_preflight::parse_dependencies(raw.as_bytes(), self.directory, source)?;
        // Keep only descriptors whose logical names do not reveal external paths
        let root = self.c_toolchain_root()?;
        let (dependencies_sha256, dependency_artifacts) =
            c_preflight::dependency_summary(&dependencies, self.directory, &root)?;
        let (mut flags, input) = self.c_observer_input()?;
        flags.extend([
            "-Xclang".into(),
            "-ast-dump=json".into(),
            "-fsyntax-only".into(),
            "-w".into(),
            "-MD".into(),
            "-MT".into(),
            "wl-dependencies".into(),
            "-MF".into(),
            "/dev/stderr".into(),
            input,
        ]);
        let (ast, raw) = self.invoke_env_bounded(
            clang,
            flags,
            &[],
            Limits {
                deadline: Duration::from_secs(30),
                output_bytes: 8 * 1024 * 1024,
            },
            1024 * 1024,
            FailureOutput::Stderr,
        )?;
        let final_dependencies = c_preflight::parse_dependencies(&raw, self.directory, source)?;
        if c_preflight::file_digest(source, crate::source::MAX_DOCUMENT_BYTES)?.0 != source_sha256
            || c_preflight::file_digest(clang, c_preflight::MAX_COMPILER_BYTES)?.0
                != compiler_sha256
            || self.c_invocation_digest()? != invocation_sha256
            || final_dependencies != dependencies
            || c_preflight::dependency_digest(
                &dependencies,
                self.directory,
                &self.c_toolchain_root()?,
            )? != dependencies_sha256
        {
            return Err(io::Error::other(
                "C semantic preflight inputs changed during compilation",
            ));
        }
        self.c_preflight = Some(CPreflightIdentity {
            source_sha256,
            compiler_sha256,
            invocation_sha256,
            dependencies_sha256,
            dependencies,
            dependency_artifacts,
            baseline_sha256: None,
            naked_receipt_sha256: None,
            adapted: None,
        });
        Ok(ast)
    }

    pub(crate) fn c_semantic_preflight(&mut self) -> io::Result<(String, Value)> {
        let source = self.directory.join("source.c");
        let clang = self.toolchain.clang.clone();
        let ast = self.scan_c_preflight_ast(&clang, &source)?;
        let (mut baseline_flags, baseline_input) = self.c_baseline_input()?;
        baseline_flags.extend([
            "-S".into(),
            "-emit-llvm".into(),
            baseline_input.clone(),
            "-o".into(),
            "-".into(),
        ]);
        let (baseline, _) = self.invoke_env_bounded(
            &clang,
            baseline_flags.clone(),
            &[],
            Limits {
                deadline: Duration::from_secs(30),
                output_bytes: 8 * 1024 * 1024,
            },
            65_536,
            FailureOutput::Stderr,
        )?;
        self.verify_c_preflight(true)?;
        let baseline = c_preflight::canonical_baseline_ir(&baseline, &baseline_input)?;
        // Compare the same compiler inputs with only the authored filename changed
        let filename_comparison =
            self.compare_baseline_filename(&clang, &baseline, &baseline_input, baseline_flags)?;
        let path = self.directory.join("c-preflight.ll");
        crate::private::write_private_file(&path, baseline.as_bytes(), false)?;
        let identity = self
            .c_preflight
            .as_mut()
            .expect("C preflight was initialized");
        identity.baseline_sha256 = Some(format!("{:x}", Sha256::digest(baseline.as_bytes())));
        let mut metadata = serde_json::json!({ "sourceFile": source.to_string_lossy(),
            "compilerSha256": identity.compiler_sha256, "invocationSha256": identity.invocation_sha256,
            "dependenciesSha256": identity.dependencies_sha256, "baselineSha256": identity.baseline_sha256 });
        if let Some(comparison) = filename_comparison {
            metadata["filenameComparison"] = comparison;
        }
        Ok((
            base64::engine::general_purpose::STANDARD.encode(ast),
            metadata,
        ))
    }

    pub(crate) fn verify_c_preflight(&self, check_source: bool) -> io::Result<()> {
        let Some(identity) = &self.c_preflight else {
            return Ok(());
        };
        let toolchain_root = self.c_toolchain_root()?;
        // Reuse per-path header digests across baseline and adapted dependency lists within one check
        let mut header_cache = c_preflight::DependencyDigestCache::new();
        let dependencies_changed = if let Some(expected) = &identity.dependency_artifacts {
            c_preflight::dependency_artifacts_cached(
                &identity.dependencies,
                self.directory,
                &toolchain_root,
                Some(&mut header_cache),
            )? != *expected
        } else {
            c_preflight::dependency_digest_cached(
                &identity.dependencies,
                self.directory,
                &toolchain_root,
                Some(&mut header_cache),
            )? != identity.dependencies_sha256
        };
        if (check_source && c_preflight::file_digest(&self.directory.join("source.c"), crate::source::MAX_DOCUMENT_BYTES)?.0 != identity.source_sha256)
            || c_preflight::file_digest(&self.toolchain.clang, c_preflight::MAX_COMPILER_BYTES)?.0 != identity.compiler_sha256
            || self.c_invocation_digest()? != identity.invocation_sha256
            || dependencies_changed
            || identity.baseline_sha256.as_ref().is_some_and(|expected|
                !matches!(c_preflight::file_digest(&self.directory.join("c-preflight.ll"), 8 * 1024 * 1024),
                    Ok((actual, _)) if &actual == expected))
            || identity.naked_receipt_sha256.as_ref().is_some_and(|expected|
                !matches!(c_preflight::file_digest(&self.directory.join("c-preflight-naked.txt"), 8 * 1024 * 1024),
                    Ok((actual, _)) if &actual == expected))
        {
            return Err(io::Error::other("C semantic preflight inputs changed before compilation"));
        }
        if let Some(adapted) = &identity.adapted {
            c_preflight::verify_adapted_inputs_cached(
                &self.directory.join("source.c"),
                &adapted.source_sha256,
                &adapted.dependencies,
                &adapted.dependency_artifacts,
                self.directory,
                &toolchain_root,
                Some(&mut header_cache),
            )?;
        }
        Ok(())
    }

    pub(crate) fn build_tool_digests(&self, rust: bool) -> io::Result<Value> {
        let clang =
            c_preflight::file_digest(&self.toolchain.clang, c_preflight::MAX_COMPILER_BYTES)?.0;
        let mut tools = serde_json::json!({"clang": clang});
        if rust {
            tools["rustc"] = serde_json::json!(
                c_preflight::file_digest(&self.toolchain.rustc, c_preflight::MAX_COMPILER_BYTES)?.0
            );
        }
        Ok(tools)
    }

    pub(crate) fn stage_c_naked_receipt(&mut self, receipt: &Value) -> io::Result<()> {
        let identity = self
            .c_preflight
            .as_mut()
            .ok_or_else(|| io::Error::other("C preflight is missing"))?;
        let invalid = || io::Error::other("Invalid C semantic preflight receipt");
        let Some(expected_baseline) = identity.baseline_sha256.as_deref() else {
            return Err(invalid());
        };
        if receipt["version"] != 1
            || receipt["sourceSha256"] != identity.source_sha256
            || receipt["compilerSha256"] != identity.compiler_sha256
            || receipt["invocationSha256"] != identity.invocation_sha256
            || receipt["dependenciesSha256"] != identity.dependencies_sha256
            || receipt["baselineSha256"].as_str() != Some(expected_baseline)
        {
            return Err(invalid());
        }
        let symbols = receipt["nakedSymbols"]
            .as_array()
            .filter(|items| items.len() <= 8192)
            .ok_or_else(invalid)?;
        let mut names = std::collections::BTreeSet::new();
        for symbol in symbols {
            let name = symbol
                .as_str()
                .filter(|name| !name.is_empty() && name.len() <= 512)
                .ok_or_else(invalid)?;
            let mut bytes = name.bytes();
            if !bytes
                .next()
                .is_some_and(|byte| byte.is_ascii_alphabetic() || b"_.$".contains(&byte))
                || !bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_.$".contains(&byte))
                || !names.insert(name)
            {
                return Err(invalid());
            }
        }
        let text = names.into_iter().fold(String::new(), |mut text, name| {
            text.push_str(name);
            text.push('\n');
            text
        });
        if text.len() > 8 * 1024 * 1024 {
            return Err(invalid());
        }
        let path = self.directory.join("c-preflight-naked.txt");
        crate::private::write_private_file(&path, text.as_bytes(), false)?;
        identity.naked_receipt_sha256 = Some(format!("{:x}", Sha256::digest(text.as_bytes())));
        Ok(())
    }
}
