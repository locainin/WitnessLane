// Measures capture archive and preview memory budgets and writes private capture files

use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::bridge::Bridge;
use crate::recording::archive::{ArchiveBudget, EVENT_PACKET_BYTES, EventArchive};

use super::planning::helper_result;

pub(super) const REPLAY_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
// Bound cumulative archive storage even when the filesystem has ample space
const MAX_RETAINED_ARCHIVE_BYTES: u64 = 1024 * 1024 * 1024;

pub(super) struct CaptureBudget {
    pub(super) archive: Option<EventArchive>,
    pub(super) archive_budget: u64,
    pub(super) preview_bytes: usize,
    pub(super) archive_buffer: u64,
    pub(super) resource_record: Option<Value>,
}

pub(super) struct CaptureWorkspace {
    _scratch: tempfile::TempDir,
    pub(super) directory: PathBuf,
    pub(super) retained: PathBuf,
    pub(super) retained_directory: Option<tempfile::TempDir>,
    pub(super) budget: CaptureBudget,
}

pub(super) fn prepare_workspace(
    bridge: &Bridge,
    run_id: &str,
    source: &str,
    plan: &Value,
    settings: &Value,
) -> io::Result<CaptureWorkspace> {
    let scratch = tempfile::Builder::new()
        .prefix("witnesslane-capture-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?;
    let directory = scratch.path().canonicalize()?;
    let roots = crate::recording::history::state_directory()?;
    crate::private::create_private_directory(&roots)?;
    // Remove incomplete setup unless target execution may have begun
    let retained_directory = tempfile::Builder::new()
        .prefix(run_id)
        .rand_bytes(0)
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(&roots)?;
    let retained = roots.join(run_id);
    let budget = measure(bridge, &roots, &retained, settings)?;
    write_private(&retained.join("authored-source.txt"), source.as_bytes())?;
    write_private(
        &retained.join("plan.json"),
        &serde_json::to_vec_pretty(plan)?,
    )?;
    Ok(CaptureWorkspace {
        _scratch: scratch,
        directory,
        retained,
        retained_directory: Some(retained_directory),
        budget,
    })
}

pub(super) fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    crate::private::write_private_file(path, bytes, true)
}

pub(super) fn measure(
    bridge: &Bridge,
    roots: &Path,
    retained: &Path,
    settings: &Value,
) -> io::Result<CaptureBudget> {
    let resources = bridge
        .request(&json!({"op":"capture-resources","directory":roots}))
        .and_then(helper_result);
    let requested_archive = settings["archiveBytes"].as_u64().unwrap_or(0);
    let archive = if requested_archive == 0 {
        None
    } else {
        let data = resources.as_ref().map_err(|error| {
            io::Error::other(format!("Cannot measure archive capacity: {error}"))
        })?;
        if data["diskBackedByMemory"] != false {
            return Err(io::Error::other(
                "Event archives require a disk-backed state directory",
            ));
        }
        let get = |key: &str| {
            data[key]
                .as_u64()
                .ok_or_else(|| io::Error::other("Missing filesystem budget measurement"))
        };
        Some(EventArchive::create(
            roots,
            retained,
            requested_archive,
            ArchiveBudget {
                aggregate_bytes: get("aggregateBytes")?.min(MAX_RETAINED_ARCHIVE_BYTES),
                reserve_bytes: get("reserveBytes")?,
            },
        )?)
    };
    let archive_budget = archive.as_ref().map_or(0, EventArchive::limit);
    let mut resource_record = None;
    let mut preview_bytes = REPLAY_PREVIEW_BYTES;
    let mut archive_buffer = u64::try_from(EVENT_PACKET_BYTES).map_err(io::Error::other)?;
    if let Ok(data) = resources {
        if data["memoryAvailableBytes"].is_u64() {
            archive_buffer = data["bufferBytes"].as_u64().unwrap_or(0);
            preview_bytes = usize::try_from(archive_buffer)
                .unwrap_or(usize::MAX)
                .min(REPLAY_PREVIEW_BYTES);
        }
        resource_record = Some(json!({
            "memoryAvailableBytes": data["memoryAvailableBytes"],
            "storageAvailableBytes": data["storageAvailableBytes"],
            "archiveBudgetBytes": archive_budget,
        }));
    }
    Ok(CaptureBudget {
        archive,
        archive_budget,
        preview_bytes,
        archive_buffer,
        resource_record,
    })
}
