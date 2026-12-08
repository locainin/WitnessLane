// Runs compiler tools inside the bounded and sanitized build environment
// Retains each exact command for the recording manifest

use std::io;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::process::{self, Limits, Termination};

use super::Builder;

#[derive(Clone, Copy)]
pub(super) enum FailureOutput {
    Combined,
    Stderr,
}

pub(super) fn run_compiler_command(
    directory: &Path,
    program: &Path,
    args: Vec<String>,
    environment: &[(&str, String)],
    limits: Limits,
    stderr_bytes: usize,
    failure_output: FailureOutput,
) -> io::Result<(Vec<String>, String, Vec<u8>)> {
    let mut command = Command::new(program);
    command
        .args(&args)
        .current_dir(directory)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", directory)
        .env("TMPDIR", directory)
        .env("LANG", "C");
    command.envs(environment.iter().map(|(name, value)| (name, value)));
    let mut audit = Vec::with_capacity(args.len() + 1);
    audit.push(program.to_string_lossy().into_owned());
    audit.extend(args);
    let output = process::run_with_stderr_limit(command, limits, stderr_bytes)?;
    if output.termination != Termination::Exited(0) {
        let (diagnostic, truncated) = match failure_output {
            FailureOutput::Combined => (
                format!(
                    "{}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                ),
                output.truncated.stdout() || output.truncated.stderr(),
            ),
            FailureOutput::Stderr => {
                // Structured stdout is not a useful diagnostic when preflight fails
                let end = output.stderr.len().min(16 * 1024);
                (
                    String::from_utf8_lossy(&output.stderr[..end]).into_owned(),
                    output.truncated.stderr() || end < output.stderr.len(),
                )
            }
        };
        let suffix = if truncated {
            "\nCompiler output was truncated."
        } else {
            ""
        };
        return Err(io::Error::other(format!(
            "Compiler did not complete ({:?}):\n{diagnostic}{suffix}",
            output.termination
        )));
    }
    if output.truncated.stdout() || output.truncated.stderr() {
        return Err(io::Error::other("Compiler output exceeded the limit"));
    }
    Ok((
        audit,
        String::from_utf8(output.stdout).map_err(io::Error::other)?,
        output.stderr,
    ))
}

impl Builder<'_> {
    pub(super) fn invoke(&mut self, program: &Path, args: Vec<String>) -> io::Result<String> {
        self.invoke_env(program, args, &[])
    }

    pub(super) fn invoke_env(
        &mut self,
        program: &Path,
        args: Vec<String>,
        environment: &[(&str, String)],
    ) -> io::Result<String> {
        self.invoke_env_bounded(
            program,
            args,
            environment,
            Limits {
                deadline: Duration::from_secs(120),
                output_bytes: 65_536,
            },
            65_536,
            FailureOutput::Combined,
        )
        .map(|(stdout, _)| stdout)
    }

    pub(super) fn invoke_env_bounded(
        &mut self,
        program: &Path,
        args: Vec<String>,
        environment: &[(&str, String)],
        limits: Limits,
        stderr_bytes: usize,
        failure_output: FailureOutput,
    ) -> io::Result<(String, Vec<u8>)> {
        let (audit, stdout, stderr) = run_compiler_command(
            self.directory,
            program,
            args,
            environment,
            limits,
            stderr_bytes,
            failure_output,
        )?;
        self.commands.push(audit);
        Ok((stdout, stderr))
    }
}
