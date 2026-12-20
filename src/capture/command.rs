// Configures target execution commands and ThreadSanitizer output directories

use std::fs;
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde_json::Value;

use crate::process::{self, Limits};
use crate::recording::archive::ArchiveSpool;
use crate::toolchain::{CaptureProfile, Toolchain};

use super::Execution;
use super::budget::CaptureBudget;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
use super::launch;

pub(super) const TSAN_HALT_ON_ERROR: bool = false;

pub(super) struct CommandSpec<'a> {
    pub(super) program: &'a Path,
    pub(super) directory: &'a Path,
    pub(super) toolchain: &'a Toolchain,
    pub(super) execution: Execution<'a>,
    pub(super) tsan_directory: Option<&'a Path>,
    pub(super) target_env: &'a [[String; 2]],
}

pub(super) fn create_tsan_directory(
    directory: &Path,
    profile: CaptureProfile,
) -> io::Result<Option<PathBuf>> {
    if profile != CaptureProfile::ObserveTsan {
        return Ok(None);
    }
    let path = directory.join("tsan");
    fs::DirBuilder::new().mode(0o700).create(&path)?;
    Ok(Some(path))
}

pub(super) fn configure(spec: &CommandSpec<'_>) -> io::Result<Command> {
    let mut command = match spec.execution {
        Execution::Native => Command::new(spec.program),
        Execution::Isolated(_) => crate::companion_sandbox::command(
            spec.program,
            spec.directory,
            &spec.toolchain.clang,
            &spec.toolchain.symbolizer,
        )?,
    };
    command
        .env_clear()
        .env(
            "PATH",
            if matches!(spec.execution, Execution::Isolated(_)) {
                "/wl-compiler:/usr/bin:/bin"
            } else {
                "/usr/bin:/bin"
            },
        )
        .env("LANG", "C");
    match spec.execution {
        Execution::Native => {
            // Keep native file access in the invoking environment
            for key in ["HOME", "TMPDIR"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        }
        Execution::Isolated(_) => {
            command
                .current_dir(spec.directory)
                .env("HOME", "/tmp")
                .env("TMPDIR", "/tmp");
        }
    }
    if let Some(path) = spec.tsan_directory {
        let prefix = path.join("report");
        let prefix = prefix
            .to_str()
            .filter(|value| !value.contains(':'))
            .ok_or_else(|| io::Error::other("Temporary path cannot be used for detector output"))?;
        let symbolizer = match spec.execution {
            Execution::Native => spec.toolchain.symbolizer.as_path(),
            Execution::Isolated(_) => Path::new(crate::companion_sandbox::SYMBOLIZER_PATH),
        };
        let symbolizer = symbolizer
            .to_str()
            .filter(|value| !value.is_empty() && !value.contains(':'))
            .ok_or_else(|| io::Error::other("Symbolizer path cannot be used in TSAN_OPTIONS"))?;
        command.env(
            "TSAN_OPTIONS",
            format!(
                "symbolize=1:external_symbolizer_path={symbolizer}:exitcode=66:halt_on_error={}:detect_deadlocks=0:report_mutex_bugs=0:log_path={prefix}:log_exe_name=0:log_suffix=",
                u8::from(TSAN_HALT_ON_ERROR),
            ),
        );
    }
    command.envs(spec.target_env.iter().map(|[key, value]| (key, value)));
    Ok(command)
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub(super) fn prepare_launch_plan(
    builder: &mut crate::compile::Builder<'_>,
    program: &Path,
    command: &Command,
    directory: &Path,
    execution: Execution<'_>,
    profile: CaptureProfile,
) -> io::Result<Option<crate::prelaunch::Plan>> {
    if matches!(execution, Execution::Native) && profile == CaptureProfile::Observe {
        launch::plan(builder, program, command, directory)
    } else {
        Ok(None)
    }
}

pub(super) struct RunRequest<'a> {
    pub(super) command: Command,
    pub(super) run_id: &'a str,
    pub(super) settings: &'a Value,
    pub(super) execution: Execution<'a>,
    pub(super) budget: CaptureBudget,
    pub(super) retained_directory: Option<tempfile::TempDir>,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    pub(super) observe_tasks: bool,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    pub(super) launch_plan: Option<&'a crate::prelaunch::Plan>,
}

pub(super) fn run_target(
    mut request: RunRequest<'_>,
) -> io::Result<(process::Result, Option<ArchiveSpool>, Option<Value>)> {
    if matches!(request.execution, Execution::Native) {
        eprintln!("Recording one execution...");
    }
    let deadline = request.settings["deadlineMs"].as_u64().unwrap_or(10_000);
    if let (Execution::Native, Some(info)) = (request.execution, &request.budget.resource_record) {
        eprintln!(
            "Capture budget: {} ms, {} replay bytes, {} archive bytes ({} memory bytes available)",
            deadline,
            request.budget.preview_bytes,
            request.budget.archive_budget,
            info["memoryAvailableBytes"]
                .as_u64()
                .map_or_else(|| "unknown".into(), |n| n.to_string())
        );
    }
    let mut spool = request
        .budget
        .archive
        .map(|archive| archive.stream(request.budget.archive_buffer))
        .transpose()?;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let launch_session = if let Some(plan) = request.launch_plan {
        plan.revalidate()?;
        let run_id = uuid::Uuid::parse_str(request.run_id).map_err(io::Error::other)?;
        let mut session = crate::process::launch::prepare(
            &mut request.command,
            *run_id.as_bytes(),
            launch::objects(plan),
        )?;
        session.observe_tasks = request.observe_tasks;
        Some(session)
    } else {
        None
    };
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
    let launch_session = None;
    let result = process::run_recorded_with_archive(
        request.command,
        Limits {
            deadline: Duration::from_millis(deadline),
            output_bytes: 65_536,
        },
        request.budget.preview_bytes,
        2 * 1024 * 1024,
        process::ArchiveCapture {
            spool: spool.as_mut(),
            limit: request.budget.archive_budget,
        },
        launch_session,
        || {
            // Keep partial evidence as soon as the target has started
            if let Some(directory) = request.retained_directory.take() {
                let _ = directory.keep();
            }
        },
    );
    if request.retained_directory.is_some()
        && let Some(spool) = spool.take()
    {
        // Release the archive guard before removing an unstarted run
        drop(spool.finish());
    }
    let mut result = result?;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    if let Some(plan) = request.launch_plan
        && let Err(error) = plan.revalidate()
    {
        eprintln!("Launch observation receipt discarded after post-run check: {error}");
        result.launch_receipt = None;
    }
    Ok((result, spool, request.budget.resource_record))
}
