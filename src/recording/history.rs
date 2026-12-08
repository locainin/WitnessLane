// Finds the local directory used for retained recordings
// Selects the most recent completed run for the viewer
// Checks saved files before treating a run as available

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use std::{fs, io};

pub const MAX_RECORDING: u64 = 8 * 1024 * 1024;
pub const MAX_MANIFEST: u64 = 256 * 1024;
const MAX_RUN_DIRECTORIES: usize = 16_384;

/// Returns the directory used for retained recordings
///
/// An absolute `XDG_STATE_HOME` takes precedence over the home directory
///
/// # Errors
///
/// - `HOME` is unset or relative and `XDG_STATE_HOME` is absent or not absolute
pub fn state_directory() -> io::Result<PathBuf> {
    Ok(crate::private::xdg_dir("XDG_STATE_HOME", ".local/state")?.join("witnesslane/runs"))
}

fn regular_metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(metadata.is_file().then_some(metadata)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn read_manifest(path: &Path) -> Option<serde_json::Value> {
    crate::private::read_bounded_regular(path, MAX_MANIFEST)
        .ok()
        .and_then(|bytes| crate::recording::json::from_slice(&bytes).ok())
        .filter(serde_json::Value::is_object)
}

pub fn same_companion_identity(primary: &serde_json::Value, child: &serde_json::Value) -> bool {
    [
        "host",
        "unitRanges",
        "sourceHash",
        "submittedSha256",
        "targetEnv",
    ]
    .into_iter()
    .all(|key| primary.get(key).is_some() && primary.get(key) == child.get(key))
}

pub fn terminal_companion_status(status: &str) -> bool {
    matches!(
        status,
        "reported" | "no-report" | "incomplete" | "runtime-failure"
    )
}

pub fn canonical_run_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id)
        .is_ok_and(|value| value.get_version_num() == 4 && value.to_string() == id)
}

struct Candidate {
    modified: SystemTime,
    trace: PathBuf,
    manifest: serde_json::Value,
    id: String,
}

fn linked_companion(
    parent: &Candidate,
    manifest: &serde_json::Value,
    child: &Candidate,
    child_manifest: &serde_json::Value,
) -> bool {
    let status = manifest["companion"]["status"].as_str();
    let detector = child_manifest.pointer("/detector/status");
    let backlink = child_manifest.get("companionOf");
    parent.id != child.id
        && canonical_run_id(&parent.id)
        && canonical_run_id(&child.id)
        && manifest["runId"] == parent.id
        && child_manifest["runId"] == child.id
        && backlink.is_none_or(|value| value.as_str() == Some(&parent.id))
        && same_companion_identity(manifest, child_manifest)
        && ((status.is_some_and(terminal_companion_status)
            && detector.is_none_or(|value| value.as_str().is_some_and(terminal_companion_status)))
            || (backlink.is_some()
                && status == Some("running")
                && detector
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(terminal_companion_status)))
        && manifest["companion"]["runId"] == child.id
        && manifest["companion"]["trace"] == format!("../{}/trace.json", child.id)
}

fn valid_recording(
    candidate: &Candidate,
    bridge: &mut Option<crate::bridge::Bridge>,
) -> io::Result<bool> {
    let Ok(bytes) = crate::private::read_bounded_regular(&candidate.trace, MAX_RECORDING) else {
        return Ok(false);
    };
    let Ok(recording) = crate::recording::json::from_slice(&bytes) else {
        return Ok(false);
    };
    let response = validate_value(&recording, bridge)?;
    response["ok"]
        .as_bool()
        .ok_or_else(|| io::Error::other("Recording validator returned an invalid response"))
}

fn validate_value(
    recording: &serde_json::Value,
    bridge: &mut Option<crate::bridge::Bridge>,
) -> io::Result<serde_json::Value> {
    let bridge = match bridge {
        Some(bridge) => bridge,
        None => bridge.insert(crate::bridge::Bridge::new()?),
    };
    bridge.request(&serde_json::json!({"op":"validate", "recording":recording}))
}

fn linked_recording(
    parent: &Candidate,
    child: &Candidate,
    bridge: &mut Option<crate::bridge::Bridge>,
) -> io::Result<bool> {
    let Ok(bytes) = crate::private::read_bounded_regular(&parent.trace, MAX_RECORDING) else {
        return Ok(false);
    };
    let Ok(primary) = crate::recording::json::from_slice(&bytes) else {
        return Ok(false);
    };
    let Some(document) = crate::viewer::companion::package_value(&parent.trace, &primary) else {
        return Ok(false);
    };
    if document["companion"]["runId"] != child.id {
        return Ok(false);
    }
    let response = validate_value(&document, bridge)?;
    Ok(response["ok"] == true
        && response["companion"]
            .as_str()
            .is_some_and(terminal_companion_status))
}

fn validated(
    index: usize,
    candidates: &[Candidate],
    cached: &mut HashMap<usize, bool>,
    bridge: &mut Option<crate::bridge::Bridge>,
) -> io::Result<bool> {
    if let Some(value) = cached.get(&index) {
        return Ok(*value);
    }
    let value = valid_recording(&candidates[index], bridge)?;
    cached.insert(index, value);
    Ok(value)
}

fn possible_parents<'a>(
    child: &Candidate,
    manifest: &'a serde_json::Value,
    incoming: &'a HashMap<String, Vec<String>>,
) -> Vec<&'a str> {
    manifest.get("companionOf").map_or_else(
        || {
            incoming
                .get(&child.id)
                .into_iter()
                .flatten()
                .map(String::as_str)
                .collect()
        },
        |value| value.as_str().into_iter().collect(),
    )
}

/// Finds the newest valid retained recording, preferring a primary over its linked companion
///
/// Returns `None` when there are no completed recordings to inspect
///
/// # Errors
///
/// - The state directory cannot be read or validation fails
/// - Retained recordings are present but none can be validated
pub fn most_recent() -> io::Result<Option<PathBuf>> {
    let root = state_directory()?;
    let entries = match fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut candidates = Vec::new();
    let mut incoming: HashMap<String, Vec<String>> = HashMap::new();
    let mut damaged_manifest = false;
    let mut inspected = 0_usize;
    for entry in entries {
        inspected += 1;
        if inspected > MAX_RUN_DIRECTORIES {
            return Err(io::Error::other(
                "Too many retained run directories in the state folder",
            ));
        }
        let entry = entry?;
        if !entry.file_type()?.is_dir()
            || uuid::Uuid::try_parse_ascii(entry.file_name().as_encoded_bytes()).is_err()
        {
            continue;
        }
        let folder = entry.path();
        let trace = folder.join("trace.json");
        let manifest_path = folder.join("manifest.json");
        let Some(trace_metadata) = regular_metadata(&trace)? else {
            continue;
        };
        let Some(manifest) = read_manifest(&manifest_path) else {
            // A missing manifest can belong to a capture still being written
            match fs::symlink_metadata(&manifest_path) {
                Ok(_) => damaged_manifest = true,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            continue;
        };
        let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if let Some(child_id) = manifest["companion"]["runId"].as_str()
            && canonical_run_id(child_id)
        {
            incoming
                .entry(child_id.to_owned())
                .or_default()
                .push(id.clone());
        }
        // Manifest updates do not change when the native capture was retained
        candidates.push(Candidate {
            modified: trace_metadata.modified()?,
            trace,
            manifest,
            id,
        });
    }
    candidates.sort_by(|left, right| {
        right
            .modified
            .cmp(&left.modified)
            .then_with(|| right.trace.cmp(&left.trace))
    });
    let positions: HashMap<_, _> = candidates
        .iter()
        .enumerate()
        .map(|(index, candidate)| (candidate.id.as_str(), index))
        .collect();
    let mut bridge = None;
    let mut cache = HashMap::new();
    for (index, child) in candidates.iter().enumerate() {
        let mut linked = 0_usize;
        for parent_id in possible_parents(child, &child.manifest, &incoming) {
            let Some(&parent_index) = positions.get(parent_id) else {
                continue;
            };
            let parent = &candidates[parent_index];
            if linked_companion(parent, &parent.manifest, child, &child.manifest)
                && linked_recording(parent, child, &mut bridge)?
            {
                cache.insert(parent_index, true);
                linked += 1;
                if linked > 1 {
                    break;
                }
            }
        }
        if linked != 1 && validated(index, &candidates, &mut cache, &mut bridge)? {
            return Ok(Some(child.trace.clone()));
        }
    }
    if candidates.is_empty() && !damaged_manifest {
        Ok(None)
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "No retained recording could be validated",
        ))
    }
}
