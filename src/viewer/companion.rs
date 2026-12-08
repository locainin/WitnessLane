// Packages a linked detector run with the native recording
// Opens sibling files through anchored directory handles
// Leaves both executions as separate portable evidence

use std::fs::File;
use std::io;
use std::path::Path;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::private::{fd_path as anchor, open_directory as directory, read_bounded_regular};
use crate::recording::history::{MAX_MANIFEST, MAX_RECORDING, canonical_run_id as canonical_id};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Companion {
    status: String,
    #[serde(rename = "runId")]
    run_id: Option<String>,
    trace: Option<String>,
    reason: Option<String>,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid companion recording link",
    )
}

fn read_companion(
    root: &File,
    native_id: &str,
    manifest: &Value,
    link: Companion,
) -> io::Result<Value> {
    if matches!(link.status.as_str(), "skipped" | "unavailable") {
        let reason = link
            .reason
            .filter(|reason| !reason.is_empty() && reason.len() <= 512)
            .ok_or_else(invalid)?;
        if link.run_id.is_some() || link.trace.is_some() {
            return Err(invalid());
        }
        return Ok(json!({ "status": link.status, "reason": reason }));
    }
    if (link.status != "running"
        && !crate::recording::history::terminal_companion_status(&link.status))
        || link.reason.is_some()
    {
        return Err(invalid());
    }
    let run_id = link.run_id.ok_or_else(invalid)?;
    if !canonical_id(&run_id)
        || run_id == native_id
        || link.trace.as_deref() != Some(&format!("../{run_id}/trace.json"))
    {
        return Err(invalid());
    }
    let running = link.status == "running";
    // Keep the chosen run directory open while reading its trace
    let run = match directory(&anchor(root).join(&run_id)) {
        Ok(run) => run,
        Err(error) if running && error.kind() == io::ErrorKind::NotFound => {
            return Ok(json!({ "status": "running", "runId": run_id }));
        }
        Err(error) => return Err(error),
    };
    let child_manifest =
        match read_bounded_regular(&anchor(&run).join("manifest.json"), MAX_MANIFEST) {
            Ok(bytes) => bytes,
            Err(error) if running && error.kind() == io::ErrorKind::NotFound => {
                return Ok(json!({ "status": "running", "runId": run_id }));
            }
            Err(error) => return Err(error),
        };
    let child_manifest =
        crate::recording::json::from_slice(&child_manifest).map_err(io::Error::other)?;
    if child_manifest.get("runId").and_then(Value::as_str) != Some(&run_id)
        || (running && child_manifest.get("companionOf").and_then(Value::as_str) != Some(native_id))
        || child_manifest
            .get("companionOf")
            .is_some_and(|parent| parent.as_str() != Some(native_id))
    {
        return Err(invalid());
    }
    // A completed child is published before the parent receives its final status
    let child_status = child_manifest
        .pointer("/detector/status")
        .and_then(Value::as_str)
        .filter(|status| crate::recording::history::terminal_companion_status(status));
    let status = if running {
        child_status.ok_or_else(invalid)?
    } else {
        child_status.unwrap_or(&link.status)
    };
    // Both captures must describe the same submitted input and selected units
    if !crate::recording::history::same_companion_identity(manifest, &child_manifest) {
        return Err(invalid());
    }
    let bytes = read_bounded_regular(&anchor(&run).join("trace.json"), MAX_RECORDING)?;
    let recording = crate::recording::json::from_slice(&bytes).map_err(io::Error::other)?;
    if recording.pointer("/timeline/runId").and_then(Value::as_str) != Some(&run_id) {
        return Err(invalid());
    }
    Ok(json!({ "status": status, "runId": run_id, "recording": recording }))
}

fn read_link(recording: &Path, id: &str) -> io::Result<Option<Value>> {
    let folder = recording.parent().ok_or_else(invalid)?;
    let root = directory(folder.parent().ok_or_else(invalid)?)?;
    let folder = directory(&anchor(&root).join(id))?;
    let manifest = match read_bounded_regular(&anchor(&folder).join("manifest.json"), MAX_MANIFEST)
    {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let manifest = crate::recording::json::from_slice(&manifest).map_err(io::Error::other)?;
    let Some(raw) = manifest.get("companion") else {
        return Ok(None);
    };
    if manifest.get("runId").and_then(Value::as_str) != Some(id) {
        return Err(invalid());
    }
    let link = Companion::deserialize(raw).map_err(|_| invalid())?;
    Ok(Some(read_companion(&root, id, &manifest, link)?))
}

pub fn package_value(recording: &Path, primary: &Value) -> Option<Value> {
    if recording
        .file_name()
        .is_none_or(|name| name != "trace.json")
        || primary.get("observationProfile").and_then(Value::as_str) != Some("observe")
    {
        return None;
    }
    let id = recording
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .filter(|id| canonical_id(id))?;
    if primary.pointer("/timeline/runId").and_then(Value::as_str) != Some(id) {
        return None;
    }
    // A damaged companion must not hide a valid native capture
    let companion = match read_link(recording, id) {
        Ok(None) => return None,
        Ok(Some(companion)) => companion,
        Err(error) => {
            eprintln!("Companion recording unavailable: {error}");
            json!({ "status": "unavailable", "reason": "The separate companion recording could not be loaded." })
        }
    };
    Some(json!({ "recordingFormat": 1, "primary": primary, "companion": companion }))
}

pub fn package(recording: &Path, primary: &Value) -> io::Result<Option<Vec<u8>>> {
    let Some(value) = package_value(recording, primary) else {
        return Ok(None);
    };
    serde_json::to_vec(&value)
        .map(Some)
        .map_err(io::Error::other)
}
