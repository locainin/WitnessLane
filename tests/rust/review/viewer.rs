// Tests the standalone recording viewer launcher
// Uses temporary recordings and controlled opener commands
// Checks embedded data and window selection behavior

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use witnesslane::viewer::write_viewer;

#[test]
fn embeds_inert_recording() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let source = directory.path().join("trace.json");
    let output = directory.path().join("viewer.html");
    fs::write(
        &source,
        br#"{"text":"</script><script>untrusted()</script>"}"#,
    )
    .expect("write file");

    write_viewer(&source, &output).expect("write descriptor");
    let html = fs::read_to_string(output).expect("read file as UTF-8");
    assert!(html.contains("id=\"embedded-recording\""));
    assert!(!html.contains("untrusted()"));
    assert!(html.contains("data:text/javascript;base64,"));
}

#[test]
fn rejects_invalid_recording_json() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let source = directory.path().join("trace.json");
    let output = directory.path().join("viewer.html");
    fs::write(&source, b"not json").expect("write file");

    assert!(write_viewer(&source, &output).is_err());
    assert!(!output.exists());
}

#[test]
fn rejects_ambiguous_recording_json() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let source = directory.path().join("trace.json");
    let output = directory.path().join("viewer.html");
    for raw in [
        br#"{"outer":{"value":1,"value":2}}"#.as_slice(),
        br#"{"outer":{"value":1,"\u0076alue":2}}"#.as_slice(),
        br#"{"outer":[{"value":1,"value":2}]}"#.as_slice(),
    ] {
        fs::write(&source, raw).expect("write file");
        assert!(write_viewer(&source, &output).is_err());
        assert!(!output.exists());
    }
}

#[test]
fn rejects_oversized_single_recording() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let source = directory.path().join("trace.json");
    let output = directory.path().join("viewer.html");
    let text =
        "x".repeat(usize::try_from(witnesslane::recordings::MAX_RECORDING).expect("convert value"));
    fs::write(&source, serde_json::json!({ "text": text }).to_string()).expect("write file");
    let error = write_viewer(&source, &output).expect_err("operation should fail");
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
    assert!(!output.exists());
}

fn executable(path: &Path, script: &str) {
    fs::write(path, script).expect("write file");
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).expect("set permissions");
}

fn view_command(directory: &Path) -> (Command, PathBuf) {
    let recording = directory.join("trace.json");
    fs::write(&recording, b"{}").expect("write file");
    let bin = directory.join("bin");
    fs::create_dir(&bin).expect("create directory");
    let mut command = Command::new(env!("CARGO_BIN_EXE_wl"));
    command
        .arg("view")
        .arg(recording)
        .env("PATH", &bin)
        .env("XDG_CACHE_HOME", directory.join("cache"))
        .env("DISPLAY", ":test")
        .env_remove("WAYLAND_DISPLAY")
        .env_remove("XDG_CURRENT_DESKTOP");
    (command, bin)
}

fn saved_viewer(output: &Output) -> PathBuf {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let path = PathBuf::from(
        String::from_utf8(output.stdout.clone())
            .expect("decode UTF-8")
            .trim(),
    );
    assert!(
        path.is_file(),
        "viewer path does not exist: {}",
        path.display()
    );
    path
}

fn hyprland_command(directory: &Path, mode: &str) -> (Command, PathBuf) {
    let (mut command, bin) = view_command(directory);
    let focused = directory.join("focused");
    executable(
        &bin.join("xdg-open"),
        "#!/bin/sh\nprintf '%s\\n' \"$1\" > \"$OPENED\"\n",
    );
    executable(
        &bin.join("hyprctl"),
        include_str!("../../fixtures/native/review/viewer-hyprctl.sh"),
    );
    command
        .env("XDG_CURRENT_DESKTOP", "Hyprland")
        .env("HYPRLAND_INSTANCE_SIGNATURE", "test")
        .env("OPENED", directory.join("opened"))
        .env("SEEN", directory.join("seen"))
        .env("FOCUSED", &focused)
        .env("MODE", mode);
    (command, focused)
}

#[test]
fn reports_failed_opener() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let (mut command, bin) = view_command(directory.path());
    executable(&bin.join("xdg-open"), "#!/bin/sh\nexit 23\n");

    let output = command.output().expect("run command");
    let path = saved_viewer(&output);
    let error = String::from_utf8(output.stderr).expect("decode UTF-8");
    assert!(error.contains("23"), "missing exit status: {error}");
    assert!(
        error.contains(path.to_str().expect("UTF-8 path")),
        "missing saved path: {error}"
    );
}

#[test]
fn skips_opener_without_display() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let (mut command, bin) = view_command(directory.path());
    let called = directory.path().join("called");
    executable(
        &bin.join("xdg-open"),
        "#!/bin/sh\nprintf called > \"$CALLED\"\n",
    );
    command.env("DISPLAY", "").env("CALLED", &called);

    let output = command.output().expect("run command");
    saved_viewer(&output);
    assert!(!called.exists(), "empty DISPLAY must not start the opener");
}

#[test]
fn focuses_identified_window() {
    let mut first_title = None;
    for mode in ["modern", "legacy"] {
        let directory = tempfile::tempdir().expect("create temp dir");
        let (mut command, focused) = hyprland_command(directory.path(), mode);
        let output = command.output().expect("run command");
        let html = fs::read_to_string(saved_viewer(&output)).expect("read file as UTF-8");
        let title = html
            .lines()
            .find(|line| line.contains("<title>"))
            .expect("find matching item");
        if let Some(previous) = &first_title {
            assert_ne!(previous, title, "each viewer needs its own window identity");
        }
        first_title = Some(title.to_owned());
        let expected = if mode == "legacy" {
            "address:0x1234"
        } else {
            "hl.dsp.focus({ window = \"address:0x1234\" })"
        };
        assert_eq!(
            fs::read_to_string(focused).expect("read file as UTF-8"),
            expected
        );
    }
}

fn embedded_json(path: &Path) -> serde_json::Value {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let html = fs::read_to_string(path).expect("read file as UTF-8");
    let prefix = "<script id=\"embedded-recording\" type=\"application/octet-stream\">";
    let encoded = html
        .split_once(prefix)
        .expect("split delimiter")
        .1
        .split_once("</script>")
        .expect("split delimiter")
        .0;
    serde_json::from_slice(&STANDARD.decode(encoded).expect("parse JSON bytes"))
        .expect("parse JSON")
}

#[test]
fn embeds_independent_companion() {
    let root = tempfile::tempdir().expect("create temp dir");
    let native_id = "e48b46fb-5e31-4e34-bac6-22e4d679a611";
    let companion_id = "c3d57504-402a-4544-82ef-6ddd50acefe0";
    let native = root.path().join(native_id);
    let companion = root.path().join(companion_id);
    fs::create_dir(&native).expect("create directory");
    fs::create_dir(&companion).expect("create directory");
    fs::write(native.join("trace.json"), format!(r#"{{"schemaVersion":3,"observationProfile":"observe","timeline":{{"runId":"{native_id}"}}}}"#)).expect("write file");
    fs::write(
        companion.join("trace.json"),
        format!(r#"{{"schemaVersion":3,"timeline":{{"runId":"{companion_id}"}}}}"#),
    )
    .expect("write file");
    let identity = r#""host":"c","unitRanges":{"c":{"start":0,"end":9}},"sourceHash":"same","submittedSha256":"same","targetEnv":[]"#;
    fs::write(native.join("manifest.json"), format!(r#"{{"runId":"{native_id}",{identity},"companion":{{"status":"reported","runId":"{companion_id}","trace":"../{companion_id}/trace.json"}}}}"#)).expect("write file");
    fs::write(
        companion.join("manifest.json"),
        format!(r#"{{"runId":"{companion_id}",{identity}}}"#),
    )
    .expect("write file");
    let output = root.path().join("viewer.html");
    write_viewer(&native.join("trace.json"), &output).expect("join worker thread");
    let document = embedded_json(&output);
    assert_eq!(document["recordingFormat"], 1);
    assert_eq!(document["primary"]["timeline"]["runId"], native_id);
    assert_eq!(document["companion"]["runId"], companion_id);
    assert_eq!(
        document["companion"]["recording"]["timeline"]["runId"],
        companion_id
    );
}

#[test]
fn preserves_primary_on_companion_path_escape() {
    let root = tempfile::tempdir().expect("create temp dir");
    let native_id = "e48b46fb-5e31-4e34-bac6-22e4d679a611";
    let companion_id = "c3d57504-402a-4544-82ef-6ddd50acefe0";
    let native = root.path().join(native_id);
    fs::create_dir(&native).expect("create directory");
    fs::write(native.join("trace.json"), format!(r#"{{"schemaVersion":3,"observationProfile":"observe","timeline":{{"runId":"{native_id}"}}}}"#)).expect("write file");
    fs::write(native.join("manifest.json"), format!(r#"{{"runId":"{native_id}","companion":{{"status":"reported","runId":"{companion_id}","trace":"../../secret"}}}}"#)).expect("write file");
    let output = root.path().join("viewer.html");
    write_viewer(&native.join("trace.json"), &output).expect("join worker thread");
    assert_eq!(embedded_json(&output)["companion"]["status"], "unavailable");
}

#[test]
fn marks_supervised_provenance_only_for_supervised_viewers() {
    let root = tempfile::tempdir().expect("create temp dir");
    let trace = root.path().join("trace.json");
    let output = root.path().join("exported-viewer.html");
    fs::write(&trace, b"{}").expect("write file");

    // Direct write_viewer and explicit `wl view <path>` stay untrusted (imported)
    write_viewer(&trace, &output).expect("write descriptor");
    let exported = fs::read_to_string(&output).expect("read file as UTF-8");
    assert!(!exported.contains("data-provenance=\"supervised\""));

    let (mut explicit, bin) = view_command(root.path());
    executable(&bin.join("xdg-open"), "#!/bin/sh\nexit 0\n");
    let explicit_output = explicit.output().expect("run command");
    let explicit_html =
        fs::read_to_string(saved_viewer(&explicit_output)).expect("read file as UTF-8");
    assert!(!explicit_html.contains("data-provenance=\"supervised\""));

    // Retained local capture opened via `wl` (no path) gets supervised provenance
    let valid_trace = fs::read("tests/fixtures/recordings/c-host.json").expect("read file");
    let parsed: serde_json::Value = serde_json::from_slice(&valid_trace).expect("parse JSON");
    let run_id = parsed["timeline"]["runId"]
        .as_str()
        .or_else(|| parsed["evidence"]["data"]["runId"].as_str())
        .or_else(|| parsed["runId"].as_str())
        .expect("fixture has a runId");
    let state_run = root.path().join(format!("state/witnesslane/runs/{run_id}"));
    fs::create_dir_all(&state_run).expect("create directories");
    fs::set_permissions(root.path().join("state"), fs::Permissions::from_mode(0o700))
        .expect("set permissions");
    fs::set_permissions(
        root.path().join("state/witnesslane"),
        fs::Permissions::from_mode(0o700),
    )
    .expect("set permissions");
    fs::set_permissions(
        root.path().join("state/witnesslane/runs"),
        fs::Permissions::from_mode(0o700),
    )
    .expect("set permissions");
    fs::set_permissions(&state_run, fs::Permissions::from_mode(0o700)).expect("set permissions");
    fs::write(state_run.join("trace.json"), &valid_trace).expect("write file");
    fs::write(
        state_run.join("manifest.json"),
        format!(r#"{{"runId":"{run_id}","host":"c","unitRanges":{{"c":{{"start":0,"end":9}}}},"sourceHash":"same","submittedSha256":"same","targetEnv":[]}}"#),
    )
    .expect("write file");

    // Unsigned retained capture in history must NOT receive supervised provenance
    let mut unsigned_recent = Command::new(env!("CARGO_BIN_EXE_wl"));
    unsigned_recent
        .env("XDG_STATE_HOME", root.path().join("state"))
        .env("XDG_CACHE_HOME", root.path().join("cache"))
        .env("PATH", &bin)
        .env_remove("WL_BROWSER")
        .env_remove("BROWSER");
    let unsigned_output = unsigned_recent.output().expect("run command");
    assert!(
        unsigned_output.status.success(),
        "{}",
        String::from_utf8_lossy(&unsigned_output.stderr)
    );
    let unsigned_html =
        fs::read_to_string(saved_viewer(&unsigned_output)).expect("read file as UTF-8");
    assert!(!unsigned_html.contains("data-provenance=\"supervised\""));

    // Signing the retained recording with this installation's provenance key grants supervised provenance
    let key = [0x42_u8; 32];
    let key_file = root.path().join("state/witnesslane/provenance.key");
    fs::write(&key_file, key).expect("write provenance key");
    fs::set_permissions(&key_file, fs::Permissions::from_mode(0o600)).expect("chmod key");
    let mut ipad = [0x36_u8; 64];
    let mut opad = [0x5c_u8; 64];
    for (index, byte) in key.iter().enumerate() {
        ipad[index] ^= byte;
        opad[index] ^= byte;
    }
    let mut inner = <sha2::Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut inner, ipad);
    sha2::Digest::update(&mut inner, &valid_trace);
    let inner_digest = sha2::Digest::finalize(inner);
    let mut outer = <sha2::Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut outer, opad);
    sha2::Digest::update(&mut outer, inner_digest);
    let mac_hex = format!("{:x}", sha2::Digest::finalize(outer));
    let mac_file = state_run.join("trace.json.provenance.mac");
    fs::write(&mac_file, mac_hex.as_bytes()).expect("write provenance mac");
    fs::set_permissions(&mac_file, fs::Permissions::from_mode(0o600)).expect("chmod mac");

    let mut recent = Command::new(env!("CARGO_BIN_EXE_wl"));
    recent
        .env("XDG_STATE_HOME", root.path().join("state"))
        .env("XDG_CACHE_HOME", root.path().join("cache"))
        .env("PATH", &bin)
        .env_remove("WL_BROWSER")
        .env_remove("BROWSER");
    let recent_output = recent.output().expect("run command");
    assert!(
        recent_output.status.success(),
        "{}",
        String::from_utf8_lossy(&recent_output.stderr)
    );
    let recent_html = fs::read_to_string(saved_viewer(&recent_output)).expect("read file as UTF-8");
    assert!(recent_html.contains("data-provenance=\"supervised\""));
    assert!(recent_html.contains("data-provenance-sha256=\""));
}
