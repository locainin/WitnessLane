// Finalizes evidence, publishes a recording, and prints its review

use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::bridge::Bridge;
use crate::compile::{Builder, compiler_bridge_snapshot, compiler_pass_snapshot};
use crate::process::{self, Termination};
use crate::recording::archive::ArchiveSpool;
use crate::toolchain::{CaptureProfile, Toolchain};

use super::planning::{helper_result, text};
use super::review_output;
use super::{CaptureRun, Execution, write_private};

const DETECTOR_COVERAGE: &str = "ThreadSanitizer checks for data races in instrumented C and Rust code, including the instrumented Rust standard library. Runtime-built libraries may be outside coverage.";

#[must_use]
pub fn bounded_text(bytes: &[u8], max: usize, already_truncated: bool) -> (String, bool) {
    let text = String::from_utf8_lossy(bytes);
    let mut end = max.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (
        text[..end].to_owned(),
        already_truncated || end < text.len(),
    )
}

// Keep build and run evidence together until publication finishes
pub(super) struct Finalization<'a> {
    pub(super) bridge: &'a Bridge,
    pub(super) source: &'a str,
    pub(super) plan: &'a Value,
    pub(super) run_id: &'a str,
    pub(super) target_env: Vec<[String; 2]>,
    pub(super) host: &'a str,
    pub(super) units: (&'a str, &'a str),
    pub(super) settings: &'a Value,
    pub(super) profile: CaptureProfile,
    pub(super) toolchain: &'a Toolchain,
    pub(super) directory: &'a Path,
    pub(super) retained: PathBuf,
    pub(super) builder: Builder<'a>,
    pub(super) build_tools: Value,
    pub(super) build_tool_versions: Value,
    pub(super) c_preflight: Option<Value>,
    pub(super) prepared: Value,
    pub(super) program: PathBuf,
    pub(super) compiler_inventory: Value,
    pub(super) build_link_proof: Option<Value>,
    pub(super) binary_sha256: String,
    pub(super) prelaunch_identity: Option<Value>,
    pub(super) execution: Execution<'a>,
    pub(super) tsan_directory: Option<PathBuf>,
    pub(super) resource_record: Option<Value>,
    pub(super) spool: Option<ArchiveSpool>,
    pub(super) result: process::Result,
    pub(super) verbose: bool,
}

struct EncodedRunResult {
    run_result: Value,
    termination: &'static str,
    code: Option<String>,
}

fn build_run_result(
    result: &process::Result,
    program: &Path,
    recorded_pid: u32,
    profile: crate::toolchain::CaptureProfile,
    tsan_bytes: &[u8],
    tsan_incomplete: bool,
) -> EncodedRunResult {
    let (stdout, stdout_truncated) =
        bounded_text(&result.stdout, 65_536, result.truncated.stdout());
    let (stderr, stderr_truncated) =
        bounded_text(&result.stderr, 65_536, result.truncated.stderr());
    let (tsan, tsan_truncated) = bounded_text(tsan_bytes, 65_536, tsan_incomplete);
    let (raw, raw_truncated) = bounded_text(&result.raw, 2 * 1024 * 1024, result.truncated.raw());
    let (native, native_truncated) =
        bounded_text(&result.native, 2 * 1024 * 1024, result.truncated.native());
    let (termination, code, signal) = match result.termination {
        Termination::Exited(code) => ("exited", Some(code.to_string()), None),
        Termination::Signaled(signal) => (
            "signaled",
            None,
            Some(nix::sys::signal::Signal::try_from(signal).map_or_else(
                |_| format!("signal-{signal}"),
                |signal| signal.as_str().to_owned(),
            )),
        ),
        Termination::Deadline => ("timeout", None, None),
        Termination::Canceled => ("signaled", None, Some("SIGKILL".to_owned())),
        Termination::Unknown => ("unknown", None, None),
    };
    let (failed_checks, failed_checks_truncated) = bounded_text(
        &result.failed_checks,
        32 * 1024,
        result.truncated.failed_checks(),
    );
    let mut run_result = json!({ "command":[program.to_string_lossy()],
        "execution":{"pid":recorded_pid.to_string(),"termination":termination,"code":code,"signal":signal,
            "elapsedNs":result.elapsed.as_nanos().to_string()},
        "stdout":stdout,"stderr":stderr,"raw":raw,"native":native,"stdoutTruncated":stdout_truncated,
        "stderrTruncated":stderr_truncated,"rawTruncated":raw_truncated,
        "failedChecks":{"text":failed_checks,"truncated":failed_checks_truncated},"nativeTruncated":native_truncated,"controlledStop":false });
    if let Some(observed) = result.process_boundary_marker {
        run_result["processBoundaryMarker"] = json!({"version": 1, "observed": observed});
    }
    if profile == crate::toolchain::CaptureProfile::ObserveTsan {
        run_result["tsan"] =
            json!({"text":tsan,"truncated":tsan_truncated,"haltOnError":super::TSAN_HALT_ON_ERROR});
    }
    EncodedRunResult {
        run_result,
        termination,
        code,
    }
}

fn emit_native_review(
    review: io::Result<review_output::ReviewOutput>,
    recording: &Value,
    termination: &str,
    code: Option<String>,
    result_termination: Termination,
    recorder_failed: bool,
    detector: &str,
) {
    if recorder_failed {
        eprintln!("Recording incomplete: the lock recorder failed and stopped capture.");
    } else {
        eprintln!(
            "Recording ready: target {termination}{}",
            code.map(|code| format!(" with status {code}"))
                .unwrap_or_default()
        );
    }
    // A failed or withheld review cannot establish finding status
    let mut review_has_finding = None;
    match review {
        Ok(output) => {
            for line in output.lines {
                eprintln!("{line}");
            }
            review_has_finding = output.has_finding;
        }
        Err(error) => eprintln!("Automatic review unavailable: {error}"),
    }
    if let Some(sites) = recording["timeline"]["siteMap"].as_array() {
        for site in sites {
            let Some(reason) = site["checkUnsupported"].as_str() else {
                continue;
            };
            let location = site["original"]["range"]["startLine"]
                .as_u64()
                .or_else(|| site["range"]["startLine"].as_u64())
                .unwrap_or(1);
            if reason == "signature" {
                eprintln!(
                    "CHECK_SIGNATURE_UNSUPPORTED at line {location}. Use (name, predicate) or the C (name, observed, expected) form with int operands."
                );
            } else {
                eprintln!("Application check unsupported at line {location} ({reason})");
            }
        }
    }
    if result_termination == Termination::Deadline
        && let Some(line) = review_output::deadline_line(review_has_finding)
    {
        eprintln!("{line}");
    }
    if recording["rawChannels"]["failedChecks"]["truncated"] == true {
        eprintln!("Failed check coverage is incomplete; additional failures may be missing.");
    }
    if detector == "runtime-failure" || detector == "incomplete" {
        eprintln!("Detector evidence is {detector}; see the retained diagnostic output.");
    } else if detector == "no-report" {
        eprintln!("{DETECTOR_COVERAGE}");
    }
}

fn emit_companion_review(
    review: io::Result<review_output::ReviewOutput>,
    termination: &str,
    code: Option<String>,
    recorder_failed: bool,
    detector: &str,
) {
    if recorder_failed {
        eprintln!("TSan companion incomplete: the lock recorder failed and stopped capture.");
    } else {
        eprintln!(
            "TSan companion: target {termination}{}",
            code.map(|code| format!(" with status {code}"))
                .unwrap_or_default()
        );
    }
    match review {
        Ok(output) => {
            for line in output.lines {
                if line.starts_with("TSan:") || line.starts_with("Automatic review unavailable:") {
                    eprintln!("{line}");
                }
            }
        }
        Err(error) => eprintln!("Automatic review unavailable: {error}"),
    }
    if detector == "runtime-failure" || detector == "incomplete" {
        eprintln!("TSan evidence is {detector}; see the retained diagnostic output.");
    }
}

fn resolve_detector_status(
    profile: crate::toolchain::CaptureProfile,
    raw_status: Option<&str>,
) -> io::Result<&'static str> {
    match (profile, raw_status) {
        (crate::toolchain::CaptureProfile::Observe, Some("disabled")) => Ok("disabled"),
        (crate::toolchain::CaptureProfile::ObserveTsan, Some("runtime-failure")) => {
            Ok("runtime-failure")
        }
        (crate::toolchain::CaptureProfile::ObserveTsan, Some("incomplete")) => Ok("incomplete"),
        (crate::toolchain::CaptureProfile::ObserveTsan, Some("reported")) => Ok("reported"),
        (crate::toolchain::CaptureProfile::ObserveTsan, Some("no-report")) => Ok("no-report"),
        _ => Err(io::Error::other("Invalid detector status from normalizer")),
    }
}

struct ManifestInput<'a> {
    run_id: &'a str,
    plan: &'a Value,
    source: &'a str,
    host: &'a str,
    mode: &'a str,
    target_env: &'a [[String; 2]],
    settings: &'a Value,
    resource_record: Option<&'a Value>,
    binary_sha256: &'a str,
    toolchain: &'a Toolchain,
    commands: &'a [Vec<String>],
    execution_value: &'a Value,
    canceled: bool,
    pass_snapshot: &'a str,
    bridge_snapshot: &'a str,
    reports: usize,
    detector: &'a str,
    observation: &'a Value,
    process_status: &'a str,
    c_preflight: Option<&'a Value>,
    execution: Execution<'a>,
}

fn write_manifest(retained: &Path, input: &ManifestInput<'_>) -> io::Result<Value> {
    let ManifestInput {
        run_id,
        plan,
        source,
        host,
        mode,
        target_env,
        settings,
        resource_record,
        binary_sha256,
        toolchain,
        commands,
        execution_value,
        canceled,
        pass_snapshot,
        bridge_snapshot,
        reports,
        detector,
        observation,
        process_status,
        c_preflight,
        execution,
    } = *input;
    let mut metadata = json!({"runId":run_id,"sourceHash":plan["sourceHash"],"submittedSha256":format!("{:x}", Sha256::digest(source.as_bytes())),
        "unitRanges":plan["unitRanges"],"host":host,"mode":mode,"targetEnv":target_env,"captureOptions":settings,"captureResources":resource_record,"binarySha256":binary_sha256,
        "toolchain":{"rustc":toolchain.rust_version,"clang":toolchain.clang_version},"buildCommands":commands,
        "execution":execution_value,"canceled":canceled,
        "compilerObserver": {"llvm":"23.1.5", "passSha256":format!("{:x}", Sha256::digest(pass_snapshot.as_bytes())),
            "bridgeSha256":format!("{:x}", Sha256::digest(bridge_snapshot.as_bytes()))},"reports":reports,
        "detector":{"name":"ThreadSanitizer","status":detector,"observation":observation,"processStatus":process_status,
            "coverage":if detector == "disabled" { "ThreadSanitizer was disabled." } else { DETECTOR_COVERAGE }}});
    if let Some(receipt) = c_preflight {
        metadata["cPreflight"] = receipt.clone();
    }
    if let Execution::Isolated(primary_id) = execution {
        metadata["companionOf"] = json!(primary_id);
    }
    let manifest_bytes = serde_json::to_vec_pretty(&metadata).map_err(io::Error::from)?;
    if manifest_bytes.len()
        > usize::try_from(crate::recording::history::MAX_MANIFEST).unwrap_or(usize::MAX)
    {
        return Err(io::Error::other(
            "Recording manifest exceeds the size limit",
        ));
    }
    crate::recording::manifest::write(
        retained,
        &manifest_bytes,
        crate::recording::manifest::Publication::Create,
    )?;
    Ok(metadata)
}

fn wrap_finalization_error(canceled: bool, error: io::Error) -> io::Error {
    if canceled && error.kind() != io::ErrorKind::Interrupted {
        io::Error::new(
            io::ErrorKind::Interrupted,
            format!("Capture canceled; finalization failed: {error}"),
        )
    } else {
        error
    }
}

fn persist_channels_and_sources(
    run: &Finalization<'_>,
    recorded_pid: u32,
    canceled: bool,
) -> io::Result<(Vec<u8>, bool, Vec<Value>)> {
    let (tsan_bytes, tsan_incomplete) = if let Some(tsan_directory) = &run.tsan_directory {
        let collected = crate::private::collect_tsan_logs(tsan_directory, recorded_pid, 65_536, 64)
            .unwrap_or_else(|_| (Vec::new(), true));
        write_private(&run.retained.join("tsan.bin"), &collected.0)
            .map_err(|error| wrap_finalization_error(canceled, error))?;
        collected
    } else {
        (Vec::new(), false)
    };
    write_private(&run.retained.join("stdout.bin"), &run.result.stdout)
        .map_err(|error| wrap_finalization_error(canceled, error))?;
    write_private(&run.retained.join("stderr.bin"), &run.result.stderr)
        .map_err(|error| wrap_finalization_error(canceled, error))?;
    write_private(&run.retained.join("events.bin"), &run.result.raw)
        .map_err(|error| wrap_finalization_error(canceled, error))?;
    write_private(&run.retained.join("native.bin"), &run.result.native)
        .map_err(|error| wrap_finalization_error(canceled, error))?;
    let mut sources = Vec::new();
    for (language, extension, original) in [("c", "c", run.units.0), ("rust", "rs", run.units.1)] {
        if original.is_empty() {
            continue;
        }
        let compiled = text(&run.prepared, &["adapted", "source", language])
            .map_err(|error| wrap_finalization_error(canceled, error))?;
        let file = run.directory.join(format!("source.{extension}"));
        write_private(
            &run.retained.join(format!("compiled.{extension}")),
            compiled.as_bytes(),
        )
        .map_err(|error| wrap_finalization_error(canceled, error))?;
        sources.push(json!({ "id": language, "text": compiled, "file": file.to_string_lossy() }));
    }
    Ok((tsan_bytes, tsan_incomplete, sources))
}

fn build_normalize_request(
    run: &Finalization<'_>,
    mode: &str,
    run_result: &Value,
    sources: &[Value],
    resource_record: Option<&Value>,
    pass_snapshot: &str,
    bridge_snapshot: &str,
) -> io::Result<Value> {
    let identity = format!("{}; LLVM 23.1.5", run.toolchain.identity());
    let mut request = json!({
        "op": "normalize",
        "plan": run.plan,
        "mode": mode,
        "runResult": run_result,
        "profile": run.profile.name(),
        "sources": sources,
        "toolchain": identity,
        "buildCommands": run.builder.commands,
        "binarySha256": run.binary_sha256,
        "buildRoot": run.directory,
        "buildDependencies": crate::compile::asset_digests(),
        "buildTools": run.build_tools,
        "buildToolVersions": run.build_tool_versions,
        "buildAuxiliaryUnits": serde_json::to_value(run.builder.auxiliary_units())?,
        "compilerInventory": run.compiler_inventory,
        "compilerSources": {
            "pass": pass_snapshot,
            "bridge": bridge_snapshot,
        },
    });
    let units = run.builder.compiler_units();
    let mut build_units = Vec::new();
    for (language, unit) in [("c", &units.c), ("rust", &units.rust)] {
        if let Some(unit) = unit {
            let mut value = serde_json::to_value(unit)?;
            value["language"] = json!(language);
            build_units.push(value);
        }
    }
    if !build_units.is_empty() {
        request["buildUnits"] = json!(build_units);
    }
    if let Some(receipt) = &run.c_preflight {
        request["cPreflight"] = receipt.clone();
    }
    if let Some(info) = resource_record {
        request["captureResources"] = info.clone();
    }
    if let Some(proof) = &run.build_link_proof {
        request["buildLinkProof"] = proof.clone();
    }
    if let Some(receipt) = &run.result.launch_receipt {
        request["launchReceipt"] = receipt.clone();
    }
    if let Some(identity) = &run.prelaunch_identity {
        request["prelaunchIdentity"] = identity.clone();
    }
    if let Some(sample) = &run.result.wait_evidence {
        match sample {
            Ok(raw) => request["waitEvidence"] = Value::String(raw.clone()),
            Err(failure) => request["waitSamplingFailure"] = json!(failure),
        }
    }
    Ok(request)
}

struct PublishInput<'a> {
    run: &'a Finalization<'a>,
    mode: &'a str,
    run_result: &'a Value,
    recording: &'a Value,
    pass_snapshot: &'a str,
    bridge_snapshot: &'a str,
    detector: &'static str,
    observation: &'a Value,
    process_status: &'a str,
    canceled: bool,
    pending_archive: Option<crate::recording::archive::PendingArchive>,
}

fn publish_artifacts(input: PublishInput<'_>) -> io::Result<(PathBuf, Value)> {
    let fail = |error| wrap_finalization_error(input.canceled, error);
    let published_archive = if let Some(pending) = input.pending_archive {
        let truncated = pending.receipt().truncated;
        Some((pending.publish().map_err(fail)?, truncated))
    } else {
        None
    };
    let artifact = input.run.retained.join("trace.json");
    let recording_bytes = serde_json::to_vec(input.recording)
        .map_err(io::Error::from)
        .map_err(fail)?;
    write_private(&artifact, &recording_bytes).map_err(fail)?;
    if let Err(error) =
        crate::recording::provenance_mac::sign_recording(&artifact, &recording_bytes)
    {
        eprintln!("wl: warning: failed to sign local recording provenance: {error}");
    }
    let metadata = write_manifest(
        &input.run.retained,
        &ManifestInput {
            run_id: input.run.run_id,
            plan: input.run.plan,
            source: input.run.source,
            host: input.run.host,
            mode: input.mode,
            target_env: &input.run.target_env,
            settings: input.run.settings,
            resource_record: input.run.resource_record.as_ref(),
            binary_sha256: &input.run.binary_sha256,
            toolchain: input.run.toolchain,
            commands: &input.run.builder.commands,
            execution_value: &input.run_result["execution"],
            canceled: input.canceled,
            pass_snapshot: input.pass_snapshot,
            bridge_snapshot: input.bridge_snapshot,
            reports: input.recording["reports"].as_array().map_or(0, Vec::len),
            detector: input.detector,
            observation: input.observation,
            process_status: input.process_status,
            c_preflight: input.run.c_preflight.as_ref(),
            execution: input.run.execution,
        },
    )
    .map_err(fail)?;
    if let Some((archive, truncated)) = published_archive {
        let path = archive.commit().map_err(fail)?;
        eprintln!("Raw event archive: {}", path.display());
        if truncated {
            eprintln!("Raw archive incomplete. Only a prefix of the event stream was retained.");
        }
    }
    Ok((artifact, metadata))
}

struct TerminalSummary<'a> {
    recording: &'a Value,
    detector_lines: Vec<String>,
    termination: &'a str,
    code: Option<String>,
    raw_termination: Termination,
    recorder_failed: bool,
    detector: &'static str,
    execution: Execution<'a>,
    verbose: bool,
    canceled: bool,
}

fn emit_terminal_summary(
    bridge: &Bridge,
    summary: TerminalSummary<'_>,
    artifact: PathBuf,
    metadata: Value,
) -> io::Result<CaptureRun> {
    let review = bridge
        .request(
            &json!({"op": "review", "recording": summary.recording, "provenance": "supervised"}),
        )
        .and_then(helper_result)
        .map(|data| {
            review_output::review_output_for_terminal(&data, summary.detector, summary.verbose)
        });
    for line in summary.detector_lines {
        eprintln!("{line}");
    }
    if matches!(summary.execution, Execution::Isolated(_)) {
        emit_companion_review(
            review,
            summary.termination,
            summary.code,
            summary.recorder_failed,
            summary.detector,
        );
        return Ok(CaptureRun {
            artifact,
            metadata,
            detector: summary.detector,
            verbose: summary.verbose,
        });
    }
    emit_native_review(
        review,
        summary.recording,
        summary.termination,
        summary.code,
        summary.raw_termination,
        summary.recorder_failed,
        summary.detector,
    );
    if summary.canceled {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            format!(
                "Capture canceled; partial recording retained at {}",
                artifact.display()
            ),
        ));
    }
    Ok(CaptureRun {
        artifact,
        metadata,
        detector: summary.detector,
        verbose: summary.verbose,
    })
}

pub(super) fn finish(mut run: Finalization<'_>) -> io::Result<CaptureRun> {
    let mode = "compiler";
    let pending_archive = run
        .spool
        .take()
        .and_then(|spool| match ArchiveSpool::finish(spool) {
            Ok(archive) => Some(archive),
            Err(error) => {
                eprintln!("Raw archive unavailable: {error}");
                None
            }
        });
    if let Some(pending) = &pending_archive
        && let Some(info) = &mut run.resource_record
    {
        info["archive"] = serde_json::to_value(pending.receipt())?;
    }
    // Events and sanitizer logs use the target's PID inside its namespace
    let recorded_pid = match run.execution {
        Execution::Native => run.result.pid,
        Execution::Isolated(_) => 1,
    };
    let canceled = run.result.termination == Termination::Canceled;
    if canceled {
        process::acknowledge_cancellation();
    }
    let fail = |error| wrap_finalization_error(canceled, error);
    let (tsan_bytes, tsan_incomplete, sources) =
        persist_channels_and_sources(&run, recorded_pid, canceled)?;
    let EncodedRunResult {
        run_result,
        termination,
        code,
    } = build_run_result(
        &run.result,
        &run.program,
        recorded_pid,
        run.profile,
        &tsan_bytes,
        tsan_incomplete,
    );
    if matches!(run.execution, Execution::Native) {
        eprintln!("Validating the recording...");
    }
    let pass_snapshot = compiler_pass_snapshot().map_err(fail)?;
    let bridge_snapshot = compiler_bridge_snapshot().map_err(fail)?;
    let request = build_normalize_request(
        &run,
        mode,
        &run_result,
        &sources,
        run.resource_record.as_ref(),
        &pass_snapshot,
        &bridge_snapshot,
    )
    .map_err(fail)?;
    let normalized = helper_result(run.bridge.request(&request).map_err(fail)?).map_err(fail)?;
    let recording = &normalized["recording"];
    let detector = resolve_detector_status(run.profile, normalized["detectorStatus"].as_str())
        .map_err(fail)?;
    let observation = &normalized["detectorObservation"];
    let process_status = normalized["processStatus"].as_str().unwrap_or_default();
    let detector_lines =
        review_output::detector_observation_lines(observation, process_status, detector)
            .ok_or_else(|| {
                fail(io::Error::other(
                    "Invalid detector observation from normalizer",
                ))
            })?;
    let recorder_failed = recording["timeline"]["supervisor"]["reason"]
        .as_str()
        .is_some_and(|reason| reason.contains("lock recorder failed; capture stopped"));
    let (artifact, metadata) = publish_artifacts(PublishInput {
        run: &run,
        mode,
        run_result: &run_result,
        recording,
        pass_snapshot: &pass_snapshot,
        bridge_snapshot: &bridge_snapshot,
        detector,
        observation,
        process_status,
        canceled,
        pending_archive,
    })?;
    emit_terminal_summary(
        run.bridge,
        TerminalSummary {
            recording,
            detector_lines,
            termination,
            code,
            raw_termination: run.result.termination,
            recorder_failed,
            detector,
            execution: run.execution,
            verbose: run.verbose,
            canceled,
        },
        artifact,
        metadata,
    )
}
