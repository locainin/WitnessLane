// Builds a standalone viewer for a saved recording
// Embeds the local interface assets and selected evidence
// Opens the result through the configured desktop launcher

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::recording::history::{MAX_MANIFEST, MAX_RECORDING};
use crate::recording::provenance_mac::{ProvenanceMacStatus, verify_recording};
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

pub(crate) mod companion;
mod launch;

const INDEX: &str = include_str!("web/index.html");
const STYLES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/styles.css"));
const THEME: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/theme-init.js"));
const VIEWER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/viewer.js"));

const ANALYSIS_WORKER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/analysis-worker.js"));
const MAX_VIEWER_DOCUMENT: u64 = MAX_RECORDING * 2 + MAX_MANIFEST + 128;
// Bound cached standalone HTML files so repeated launches do not fill disk
const MAX_CACHED_VIEWERS: usize = 32;

/// Writes a standalone viewer containing the saved recording
///
/// # Errors
///
/// Returns an error if the recording cannot be read or packaged, the template is
/// invalid, or the output cannot be created and written
pub fn write_viewer(recording: &Path, output: &Path) -> io::Result<()> {
    let bytes = crate::private::read_bounded_regular(recording, MAX_VIEWER_DOCUMENT)?;
    let script = recording_script(recording, bytes, false)?;
    write_html(output, None, &script)
}

fn recording_script(recording: &Path, bytes: Vec<u8>, supervised: bool) -> io::Result<String> {
    let input = crate::recording::json::from_slice(&bytes).map_err(io::Error::other)?;
    // Exported companions contain two recordings that the viewer validates separately
    if bytes.len() > usize::try_from(MAX_RECORDING).unwrap_or(usize::MAX)
        && input
            .get("recordingFormat")
            .and_then(serde_json::Value::as_u64)
            != Some(1)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Recording exceeds 8 MiB",
        ));
    }
    let bytes = companion::package(recording, &input)?.unwrap_or(bytes);
    if bytes.len() > usize::try_from(MAX_VIEWER_DOCUMENT).unwrap_or(usize::MAX) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Recording exceeds the storage limit",
        ));
    }
    let provenance_attrs = if supervised {
        let digest = format!("{:x}", Sha256::digest(&bytes));
        format!(" data-provenance=\"supervised\" data-provenance-sha256=\"{digest}\"")
    } else {
        String::new()
    };
    // Encode directly into the script to avoid a second copy of large recordings
    let mut script = format!(
        "<script id=\"embedded-recording\" type=\"application/octet-stream\"{provenance_attrs}>"
    );
    STANDARD.encode_string(bytes, &mut script);
    script.push_str("</script>");
    Ok(script)
}

// Both entry points need the analysis worker so a later import works offline
fn write_html(output: &Path, title: Option<&str>, recording: &str) -> io::Result<()> {
    let replacements = [
        (
            "<script src=\"/theme-init.js\"></script>",
            format!(
                "<script src=\"data:text/javascript;base64,{}\"></script>",
                STANDARD.encode(THEME)
            ),
        ),
        (
            "<link rel=\"stylesheet\" href=\"/styles.css\">",
            format!(
                "<link rel=\"stylesheet\" href=\"data:text/css;base64,{}\">",
                STANDARD.encode(STYLES)
            ),
        ),
        (
            "<script type=\"module\" src=\"/app.js\"></script>",
            format!(
                "<script defer src=\"data:text/javascript;base64,{}\"></script>",
                STANDARD.encode(VIEWER)
            ),
        ),
        (
            "</body>",
            format!(
                "{recording}<script id=\"embedded-analysis-worker\" type=\"application/octet-stream\">{}</script></body>",
                STANDARD.encode(ANALYSIS_WORKER)
            ),
        ),
    ];
    let mut html = INDEX.to_owned();
    for (from, to) in replacements {
        if html.matches(from).count() != 1 {
            return Err(io::Error::other(
                "Viewer template does not match the packaged assets",
            ));
        }
        html = html.replacen(from, &to, 1);
    }
    if let Some(title) = title {
        let original = "<title>WitnessLane · Boundary Explorer</title>";
        if html.matches(original).count() != 1 {
            return Err(io::Error::other("Viewer template title is missing"));
        }
        html = html.replacen(original, &format!("<title>{title}</title>"), 1);
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(output)?;
    output.write_all(html.as_bytes())?;
    output.sync_all()
}

/// Creates and opens a cached standalone viewer for the recording
///
/// # Errors
///
/// Returns an error if the cache or viewer cannot be created or resolved
pub fn open(recording: &Path) -> io::Result<PathBuf> {
    let bytes = crate::private::read_bounded_regular(recording, MAX_VIEWER_DOCUMENT)?;
    open_cached(&recording_script(recording, bytes, false)?)
}

/// Creates and opens a cached standalone viewer for a locally supervised recording,
/// requiring a verified local HMAC sidecar bound to the exact packaged bytes
///
/// # Errors
///
/// Returns an error if the cache or viewer cannot be created or resolved
pub fn open_supervised(recording: &Path) -> io::Result<PathBuf> {
    open_verified(recording)
}

/// Creates and opens a cached standalone viewer, granting supervised provenance only when the recording's HMAC verifies
///
/// # Errors
///
/// Returns an error if the cache or viewer cannot be created or resolved
pub fn open_verified(recording: &Path) -> io::Result<PathBuf> {
    let bytes = crate::private::read_bounded_regular(recording, MAX_VIEWER_DOCUMENT)?;
    let supervised = matches!(
        verify_recording(recording, &bytes),
        ProvenanceMacStatus::Verified
    );
    open_cached(&recording_script(recording, bytes, supervised)?)
}

/// Opens the offline recording picker without consulting capture history
///
/// # Errors
///
/// Returns an error if the viewer cannot be written to the cache
pub fn open_welcome() -> io::Result<PathBuf> {
    open_cached("")
}

fn open_cached(recording: &str) -> io::Result<PathBuf> {
    let cache = crate::private::cache_root()?.join("witnesslane/viewers");
    crate::private::create_private_directory(&cache)?;
    let id = uuid::Uuid::new_v4();
    let html = cache.join(format!("viewer-{id}.html"));
    let title = format!("WitnessLane · Boundary Explorer · {id}");
    write_html(&html, Some(&title), recording)?;
    // Keep the newly written viewer and remove only older cached HTML files
    prune_cached_viewers(&cache, &html);
    let html = html.canonicalize()?;
    launch::open(&html, &title);
    Ok(html)
}

fn prune_cached_viewers(cache: &Path, keep: &Path) {
    let Ok(entries) = fs::read_dir(cache) else {
        return;
    };
    let mut older = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(id) = name
            .strip_prefix("viewer-")
            .and_then(|s| s.strip_suffix(".html"))
        else {
            continue;
        };
        if uuid::Uuid::try_parse(id).is_err() {
            continue;
        }
        // Skip symlinks and directories so cleanup only removes regular cached viewers
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        older.push((modified, name, path));
    }
    let keep_older = MAX_CACHED_VIEWERS.saturating_sub(1);
    if older.len() <= keep_older {
        return;
    }
    // Sort oldest first so only excess stale HTML files get removed
    older.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
    let remove_count = older.len() - keep_older;
    for (_, _, path) in older.into_iter().take(remove_count) {
        let _ = fs::remove_file(path);
    }
}
