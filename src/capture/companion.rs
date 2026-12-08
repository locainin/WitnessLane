// Manages the optional companion and its retained link

use std::fs;
use std::io;
use std::path::Path;

use serde_json::{Value, json};

use crate::bridge::Bridge;
use crate::compile::ObserverArtifacts;
use crate::process;

use super::{CaptureRun, Execution, bounded_text, capture_plan};

pub(super) fn save_companion(run: &mut CaptureRun, mut companion: Value) -> io::Result<()> {
    if let Some(reason) = companion["reason"].as_str() {
        companion["reason"] = json!(bounded_text(reason.as_bytes(), 512, false).0);
    }
    run.metadata["companion"] = companion;
    // Replace the manifest only after the new link is fully written
    let directory = run
        .artifact
        .parent()
        .ok_or_else(|| io::Error::other("Recording directory is missing"))?;
    crate::recording::manifest::write(
        directory,
        &serde_json::to_vec_pretty(&run.metadata)?,
        crate::recording::manifest::Publication::Replace,
    )
}

fn canceled_companion(native: &CaptureRun) -> io::Error {
    io::Error::new(
        io::ErrorKind::Interrupted,
        format!(
            "Companion canceled; native recording retained at {}",
            native.artifact.display()
        ),
    )
}

pub(super) fn record(
    bridge: &Bridge,
    source: &str,
    path: &Path,
    plan: &Value,
    run_id: &str,
    observer_artifacts: Option<&mut ObserverArtifacts>,
    native: &mut CaptureRun,
) -> io::Result<()> {
    eprintln!("Native recording: {}", native.artifact.display());
    let availability = crate::companion_sandbox::is_available();
    if process::cancellation_requested()
        || availability
            .as_ref()
            .is_err_and(|error| error.kind() == io::ErrorKind::Interrupted)
    {
        if let Err(error) = save_companion(
            native,
            json!({"status":"skipped", "reason":"companion canceled before execution"}),
        ) {
            eprintln!("Could not retain the companion status: {error}");
        }
        return Err(canceled_companion(native));
    }
    if let Err(error) = availability {
        let reason = error.to_string();
        eprintln!("Requested TSan companion skipped: {reason}.");
        if let Err(error) = save_companion(native, json!({"status":"skipped", "reason":reason})) {
            eprintln!("Could not retain the companion status: {error}");
        }
    } else {
        let companion_id = uuid::Uuid::new_v4().to_string();
        let trace = format!("../{companion_id}/trace.json");
        // Reuse the selected source units even if the input file changes
        let mut companion_plan = plan.clone();
        companion_plan["runId"] = json!(companion_id);
        companion_plan["inspectionId"] = json!(uuid::Uuid::new_v4().to_string());
        companion_plan["captureOptions"]["profile"] = json!("observe-tsan");
        let pending = json!({"status":"running", "runId":companion_id, "trace":trace});
        if let Err(error) = save_companion(native, pending) {
            eprintln!("Requested TSan companion skipped: could not retain its link ({error}).");
        } else {
            eprintln!("Recording a separate isolated TSan companion ({companion_id})...");
            match capture_plan(
                bridge,
                source,
                path,
                &companion_plan,
                Execution::Isolated(run_id),
                observer_artifacts,
                native.verbose,
            ) {
                Ok(companion) => {
                    let state =
                        json!({"status":companion.detector, "runId":companion_id, "trace":trace});
                    if let Err(error) = save_companion(native, state) {
                        eprintln!("Could not retain the companion link: {error}");
                    }
                    eprintln!("TSan companion: {}", companion.artifact.display());
                    if companion.metadata["canceled"] == true || process::cancellation_requested() {
                        return Err(canceled_companion(native));
                    }
                }
                Err(error) => {
                    let canceled = error.kind() == io::ErrorKind::Interrupted
                        || process::cancellation_requested();
                    // A retained child manifest lets the pending link resolve in the viewer
                    let retained = native
                        .artifact
                        .parent()
                        .and_then(Path::parent)
                        .is_some_and(|root| {
                            matches!(
                                fs::symlink_metadata(root.join(&companion_id).join("manifest.json")),
                                Ok(meta) if meta.is_file()
                            )
                        });
                    if retained {
                        eprintln!("TSan companion link retained after finalization error: {error}");
                    } else {
                        eprintln!("Requested TSan companion unavailable: {error}");
                        if let Err(error) = save_companion(
                            native,
                            json!({"status":"unavailable", "reason":error.to_string()}),
                        ) {
                            eprintln!("Could not retain the companion status: {error}");
                        }
                    }
                    if canceled {
                        return Err(canceled_companion(native));
                    }
                }
            }
        }
    }
    Ok(())
}
