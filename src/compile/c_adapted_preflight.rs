// Compare the final adapted C unit before any possible filename change
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    AdaptedFilenameIdentity, Builder, c_filename_comparison, c_preflight, command::FailureOutput,
};
use crate::process::Limits;

const MAX_IR_BYTES: usize = 8 * 1024 * 1024;

fn unavailable<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error)
            if error.kind() == io::ErrorKind::Interrupted
                || crate::process::cancellation_requested() =>
        {
            Err(error)
        }
        Err(_) => Ok(None),
    }
}

impl Builder<'_> {
    fn verify_adapted_inputs(
        &self,
        source_sha256: &str,
        dependencies: &[PathBuf],
        expected: &c_preflight::DependencyArtifacts,
    ) -> io::Result<()> {
        self.verify_c_preflight(false)?;
        c_preflight::verify_adapted_inputs(
            &self.directory.join("source.c"),
            source_sha256,
            dependencies,
            expected,
            self.directory,
            &self.c_toolchain_root()?,
        )
    }

    fn scan_adapted_dependencies(
        &mut self,
        source: &Path,
        source_sha256: &str,
        flags: &[String],
        input: &str,
    ) -> io::Result<Option<(Vec<std::path::PathBuf>, c_preflight::DependencyArtifacts)>> {
        let mut scan = flags.to_vec();
        scan.extend([
            "-Wno-everything".into(),
            "-Werror=date-time".into(),
            "-M".into(),
            "-MT".into(),
            "wl-dependencies".into(),
            input.to_owned(),
        ]);
        let clang = self.toolchain.clang.clone();
        let scanned = self.invoke_env_bounded(
            &clang,
            scan,
            &[],
            Limits {
                deadline: Duration::from_secs(30),
                output_bytes: 1024 * 1024,
            },
            65_536,
            FailureOutput::Stderr,
        );
        self.verify_c_preflight(false)?;
        if c_preflight::file_digest(source, c_preflight::MAX_ADAPTED_BYTES)?.0 != source_sha256 {
            return Err(io::Error::other("Adapted C comparison source changed"));
        }
        let Some((raw, _)) = unavailable(scanned)? else {
            return Ok(None);
        };
        let Some(dependencies) = unavailable(c_preflight::parse_dependencies(
            raw.as_bytes(),
            self.directory,
            source,
        ))?
        else {
            return Ok(None);
        };
        // External headers cannot enter a path-free evidence container
        let Some(artifacts) = unavailable(c_preflight::dependency_artifacts(
            &dependencies,
            self.directory,
            &self.c_toolchain_root()?,
        ))?
        else {
            return Ok(None);
        };
        self.verify_adapted_inputs(source_sha256, &dependencies, &artifacts)?;
        Ok(Some((dependencies, artifacts)))
    }

    pub(crate) fn c_adapted_filename_comparison(
        &mut self,
        adapted: &str,
        receipt: &Value,
    ) -> io::Result<Option<c_filename_comparison::Digests>> {
        let comparison = &receipt["filenameComparison"];
        if comparison["version"] != 1
            || comparison["originalSha256"] != receipt["baselineSha256"]
            || comparison["originalSha256"] != comparison["logicalSha256"]
            || comparison["originalSha256"].as_str().is_none()
            || !self.source_name.is_some_and(Path::is_absolute)
            || self.c_preflight.as_ref().is_none_or(|identity| {
                identity.dependency_artifacts.is_none() || identity.adapted.is_some()
            })
        {
            return Ok(None);
        }
        // Bind the generated source before asking Clang for its full dependency set
        let source = self.directory.join("source.c");
        let Ok(length) = u64::try_from(adapted.len()) else {
            return Ok(None);
        };
        if length > c_preflight::MAX_ADAPTED_BYTES {
            return Ok(None);
        }
        let source_sha256 = format!("{:x}", Sha256::digest(adapted.as_bytes()));
        self.verify_c_preflight(false)?;
        if c_preflight::file_digest(&source, c_preflight::MAX_ADAPTED_BYTES)?.0 != source_sha256 {
            return Err(io::Error::other("Adapted C comparison source changed"));
        }
        let (mut flags, input) = self.c_baseline_input()?;
        let Some((dependencies, artifacts)) =
            self.scan_adapted_dependencies(&source, &source_sha256, &flags, &input)?
        else {
            return Ok(None);
        };
        flags.extend([
            "-Wno-everything".into(),
            "-Werror=date-time".into(),
            "-MD".into(),
            "-MT".into(),
            "wl-dependencies".into(),
            "-MF".into(),
            "/dev/stderr".into(),
            "-S".into(),
            "-emit-llvm".into(),
            input.clone(),
            "-o".into(),
            "-".into(),
        ]);
        let clang = self.toolchain.clang.clone();
        let mut changed = None;
        let result = c_filename_comparison::compare(&flags, &input, |args| {
            let checked = self.verify_adapted_inputs(&source_sha256, &dependencies, &artifacts);
            if let Err(error) = checked {
                changed = Some(error);
                return Err(io::Error::other("Adapted C comparison inputs changed"));
            }
            let compiled = self.invoke_env_bounded(
                &clang,
                args.to_vec(),
                &[],
                Limits {
                    deadline: Duration::from_secs(30),
                    output_bytes: MAX_IR_BYTES,
                },
                1024 * 1024,
                FailureOutput::Stderr,
            );
            let checked = self.verify_adapted_inputs(&source_sha256, &dependencies, &artifacts);
            if let Err(error) = checked {
                changed = Some(error);
                return Err(io::Error::other("Adapted C comparison inputs changed"));
            }
            let (ir, raw) = compiled?;
            if c_preflight::parse_dependencies(&raw, self.directory, &source)? != dependencies {
                return Err(io::Error::other("Adapted C dependency selection changed"));
            }
            Ok(ir)
        });
        if let Some(error) = changed {
            return Err(error);
        }
        self.verify_adapted_inputs(&source_sha256, &dependencies, &artifacts)?;
        let Some(Some(digests)) = unavailable(result)? else {
            return Ok(None);
        };
        self.c_preflight
            .as_mut()
            .expect("C preflight checked above")
            .adapted = Some(AdaptedFilenameIdentity {
            source_sha256,
            dependencies,
            dependency_artifacts: artifacts,
        });
        Ok(Some(digests))
    }
}
