// Coordinates a local recording from source through validation
// Builds the selected units, supervises the target, and saves evidence
// Keeps captured output and run settings with the recording

use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::bridge::Bridge;
use crate::process;
use crate::source::read_document;

mod budget;
mod build;
mod command;
mod companion;
mod finalize;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "capture/launch.rs"]
mod launch;
mod planning;
mod review_output;

pub use finalize::bounded_text;

use budget::write_private;
use command::TSAN_HALT_ON_ERROR;
use planning::{plan, text};

#[derive(Clone, Copy)]
enum Execution<'a> {
    Native,
    Isolated(&'a str),
}

struct CaptureRun {
    artifact: PathBuf,
    metadata: Value,
    detector: &'static str,
    verbose: bool,
}

fn capture_error(error: io::Error) -> io::Error {
    if process::cancellation_requested() && error.kind() != io::ErrorKind::Interrupted {
        io::Error::new(
            io::ErrorKind::Interrupted,
            format!("Capture canceled: {error}"),
        )
    } else {
        error
    }
}

/// Builds and records the selected source using the requested capture settings
///
/// # Errors
///
/// Returns an error if preparation, compilation, execution, or evidence storage fails
pub fn capture(
    path: &Path,
    choice: Option<&str>,
    target_env: &[[String; 2]],
    capture_options: &Value,
) -> io::Result<PathBuf> {
    capture_with_display(path, choice, target_env, capture_options, false, false)
}

/// Records the source and runs the requested companion comparison
///
/// # Errors
///
/// Returns an error if preparation, compilation, execution, or evidence storage fails
pub fn compare(
    path: &Path,
    choice: Option<&str>,
    target_env: &[[String; 2]],
    capture_options: &Value,
) -> io::Result<PathBuf> {
    capture_with_display(path, choice, target_env, capture_options, true, false)
}

/// Builds and records the selected source with explicit companion and terminal verbosity settings
///
/// # Errors
///
/// Returns an error if preparation, compilation, execution, or evidence storage fails
pub fn capture_with_display(
    path: &Path,
    choice: Option<&str>,
    target_env: &[[String; 2]],
    capture_options: &Value,
    compare: bool,
    verbose: bool,
) -> io::Result<PathBuf> {
    capture_source(path, choice, target_env, capture_options, compare, verbose)
        .map_err(capture_error)
}

fn capture_source(
    path: &Path,
    choice: Option<&str>,
    target_env: &[[String; 2]],
    capture_options: &Value,
    compare: bool,
    verbose: bool,
) -> io::Result<PathBuf> {
    let source = read_document(path)?;
    let mut capture_options = capture_options.clone();
    let profile = crate::toolchain::CaptureProfile::from_capture_options(&capture_options)?;
    if compare && profile != crate::toolchain::CaptureProfile::Observe {
        return Err(io::Error::other(
            "A comparison starts with the native observer profile",
        ));
    }
    capture_options["profile"] = json!(profile.name());
    let bridge = Bridge::new()?;
    let run_id = uuid::Uuid::new_v4().to_string();
    let inspection_id = uuid::Uuid::new_v4().to_string();
    eprintln!("Analyzing source...");
    let plan = plan(
        &bridge,
        &source,
        &run_id,
        &inspection_id,
        choice,
        target_env,
        &capture_options,
    )?;
    if compare {
        eprintln!("Requested a native execution and a separate isolated TSan execution.");
    }
    let mut observer_artifacts = compare.then(crate::compile::ObserverArtifacts::default);
    let mut native = capture_plan(
        &bridge,
        &source,
        path,
        &plan,
        Execution::Native,
        observer_artifacts.as_mut(),
        verbose,
    )?;
    if compare {
        // Reuse observer inputs from the native build for the separate run
        companion::record(
            &bridge,
            &source,
            path,
            &plan,
            &run_id,
            observer_artifacts.as_mut(),
            &mut native,
        )?;
    } else if profile == crate::toolchain::CaptureProfile::Observe
        && let Err(error) = companion::save_companion(
            &mut native,
            json!({"status":"skipped", "reason":"not requested"}),
        )
    {
        eprintln!("Could not retain the companion status: {error}");
    }
    if process::cancellation_requested() {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            format!(
                "Capture canceled; native recording retained at {}",
                native.artifact.display()
            ),
        ));
    }
    Ok(native.artifact)
}

fn explain_mixed_coverage(verbose: bool, reason: Option<&str>) {
    // A symbol from authored code may contain terminal control characters
    if verbose && let Some(reason) = reason {
        eprintln!("Mixed compiler proof incomplete: {reason:?}");
    }
}

fn capture_plan(
    bridge: &Bridge,
    source: &str,
    source_path: &Path,
    plan: &Value,
    execution: Execution<'_>,
    observer_artifacts: Option<&mut crate::compile::ObserverArtifacts>,
    verbose: bool,
) -> io::Result<CaptureRun> {
    let run_id = text(plan, &["runId"])?;
    let target_env: Vec<[String; 2]> = serde::Deserialize::deserialize(&plan["targetEnv"])?;
    let host = text(plan, &["host"])?;
    let units = (
        text(plan, &["units", "c"])?,
        text(plan, &["units", "rust"])?,
    );
    let settings = &plan["captureOptions"];
    let profile = crate::toolchain::CaptureProfile::from_capture_options(settings)?;
    let (toolchain, observer) = build::discover_tools(!units.1.is_empty(), profile, execution)?;
    let workspace = budget::prepare_workspace(bridge, run_id, source, plan, settings)?;
    let directory = workspace.directory.as_path();

    let mut compiled = build::compile_target(build::CompileRequest {
        bridge,
        plan,
        host,
        units,
        source_path,
        directory,
        profile,
        toolchain: &toolchain,
        observer: &observer,
        execution,
        observer_artifacts,
    })?;
    explain_mixed_coverage(verbose, compiled.builder.mixed_coverage_gap.as_deref());
    let tsan_directory = command::create_tsan_directory(directory, profile)?;
    let target_command = command::configure(&command::CommandSpec {
        program: &compiled.program,
        directory,
        toolchain: &toolchain,
        execution,
        tsan_directory: tsan_directory.as_deref(),
        target_env: &target_env,
    })?;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let launch_plan = command::prepare_launch_plan(
        &mut compiled.builder,
        &compiled.program,
        &target_command,
        directory,
        execution,
        profile,
    )?;

    let verified = build::verify_and_plan(build::VerifyRequest {
        bridge,
        plan,
        run_id,
        has_rust: !units.1.is_empty(),
        toolchain: &toolchain,
        observer: &observer,
        builder: &compiled.builder,
        build_tools: compiled.build_tools,
        c_preflight: compiled.c_preflight.as_ref(),
        program: &compiled.program,
        outputs: compiled.outputs,
    })?;

    // Keep only pre-execution observer bytes for the separate companion build
    compiled.builder.freeze_observer_artifacts();

    let (result, spool, resource_record) = command::run_target(command::RunRequest {
        command: target_command,
        run_id,
        settings,
        execution,
        budget: workspace.budget,
        retained_directory: workspace.retained_directory,
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        observe_tasks: compiled.builder.mixed_coverage_gap.is_some(),
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        launch_plan: launch_plan.as_ref(),
    })?;
    finalize::finish(finalize::Finalization {
        bridge,
        source,
        plan,
        run_id,
        target_env,
        host,
        units,
        settings,
        profile,
        toolchain: &toolchain,
        directory,
        retained: workspace.retained,
        builder: compiled.builder,
        build_tools: verified.build_tools,
        build_tool_versions: verified.build_tool_versions,
        c_preflight: compiled.c_preflight,
        prepared: compiled.prepared,
        program: compiled.program,
        compiler_inventory: verified.compiler_inventory,
        build_link_proof: verified.build_link_proof,
        binary_sha256: verified.binary_sha256,
        prelaunch_identity: verified.prelaunch_identity,
        execution,
        tsan_directory,
        resource_record,
        spool,
        result,
        verbose,
    })
}
