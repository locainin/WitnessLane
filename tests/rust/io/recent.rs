// Tests discovery of retained local recordings
// Creates completed runs in temporary state directories
// Checks recent selection and missing-path diagnostics

use std::fs::{self, File, FileTimes};
use std::io::Write;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::{Command, Output};
use std::time::{Duration, SystemTime};

fn run(home: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_wl"))
        .args(args)
        .current_dir(home)
        .env("XDG_STATE_HOME", home.join("state"))
        .env("XDG_CACHE_HOME", crate::test_cache::shared_test_cache())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .output()
        .expect("run command")
}

fn completed_run(runs: &Path, id: &str, seconds: u64) {
    let folder = runs.join(id);
    fs::create_dir_all(&folder).expect("create directories");
    let text = fs::read_to_string(
        "tests/fixtures/recordings/native-findings/c-lost-update-recording.json",
    )
    .expect("read file as UTF-8");
    let input: serde_json::Value = serde_json::from_str(&text).expect("parse JSON");
    let original = input["timeline"]["runId"]
        .as_str()
        .expect("expected JSON string");
    let mut trace: serde_json::Value =
        serde_json::from_str(&text.replace(original, id)).expect("parse JSON");
    trace["observationProfile"] = serde_json::json!("observe");
    fs::write(
        folder.join("trace.json"),
        serde_json::to_vec(&trace).expect("serialize JSON"),
    )
    .expect("write file");
    File::open(folder.join("trace.json"))
        .expect("open file")
        .set_times(
            FileTimes::new().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds)),
        )
        .expect("operation should succeed");
    let mut manifest = File::create(folder.join("manifest.json")).expect("create file");
    manifest.write_all(b"{}").expect("write bytes");
    manifest
        .set_times(
            FileTimes::new().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds)),
        )
        .expect("operation should succeed");
}

fn completed_companion(runs: &Path, id: &str, seconds: u64) {
    completed_run(runs, id, seconds);
    let path = runs.join(id).join("trace.json");
    let mut trace: serde_json::Value =
        serde_json::from_slice(&fs::read(&path).expect("read file")).expect("parse JSON");
    trace["observationProfile"] = serde_json::json!("observe-tsan");
    trace["rawChannels"]["tsan"] = serde_json::json!({"text":"", "truncated":false});
    fs::write(&path, serde_json::to_vec(&trace).expect("serialize JSON")).expect("write file");
    File::open(path)
        .expect("open file")
        .set_times(
            FileTimes::new().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds)),
        )
        .expect("operation should succeed");
}

#[test]
fn opens_latest_recording() {
    let home = tempfile::tempdir().expect("create temp dir");
    let runs = home.path().join("state/witnesslane/runs");
    let older = "55555555-5555-4555-8555-555555555555";
    let latest = "11111111-1111-4111-8111-111111111111";
    completed_run(&runs, older, 10);
    completed_run(&runs, latest, 20);
    // An unfinished run and a linked run directory must be ignored
    fs::create_dir(runs.join("44444444-4444-4444-8444-444444444444")).expect("create directory");
    symlink(
        runs.join(latest),
        runs.join("99999999-9999-4999-8999-999999999999"),
    )
    .expect("create symlink");
    for args in [&[][..], &["view"][..]] {
        let result = run(home.path(), args);
        assert!(result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains(latest));
        assert!(
            Path::new(
                String::from_utf8(result.stdout)
                    .expect("decode UTF-8")
                    .trim()
            )
            .is_file()
        );
    }
}

#[test]
fn skips_ambiguous_recent_recording() {
    let home = tempfile::tempdir().expect("create temp dir");
    let runs = home.path().join("state/witnesslane/runs");
    let older = "55555555-5555-4555-8555-555555555555";
    let latest = "11111111-1111-4111-8111-111111111111";
    completed_run(&runs, older, 10);
    completed_run(&runs, latest, 20);
    let path = runs.join(latest).join("trace.json");
    let original = fs::read_to_string(&path).expect("read file as UTF-8");
    for key in [r#""schemaVersion""#, r#""\u0073chemaVersion""#] {
        let ambiguous = original.replacen('{', &format!("{{{key}:99,"), 1);
        fs::write(&path, ambiguous).expect("write file");
        let output = run(home.path(), &["view"]);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let message = String::from_utf8_lossy(&output.stderr);
        assert!(message.contains(older), "{message}");
        assert!(!message.contains(latest), "{message}");
    }
}

#[test]
fn excludes_linked_companion_from_recent() {
    let home = tempfile::tempdir().expect("create temp dir");
    let runs = home.path().join("state/witnesslane/runs");
    let primary = "11111111-1111-4111-8111-111111111111";
    let companion = "99999999-9999-4999-8999-999999999999";
    completed_run(&runs, primary, 10);
    completed_companion(&runs, companion, 20);
    let identity =
        r#""host":"c","unitRanges":{},"sourceHash":"same","submittedSha256":"same","targetEnv":[]"#;
    fs::write(
        runs.join(primary).join("manifest.json"),
        format!(r#"{{"runId":"{primary}",{identity},"companion":{{"status":"running","runId":"{companion}","trace":"../{companion}/trace.json"}}}}"#),
    )
    .expect("write file");
    fs::write(
        runs.join(companion).join("manifest.json"),
        format!(r#"{{"runId":"{companion}",{identity},"companionOf":"{primary}","detector":{{"status":"no-report"}}}}"#),
    )
    .expect("write file");
    let output = run(home.path(), &[]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stderr).contains(primary));
}

#[test]
fn explains_empty_history() {
    let home = tempfile::tempdir().expect("create temp dir");
    let result = run(home.path(), &[]);
    assert!(result.status.success());
    assert!(String::from_utf8_lossy(&result.stdout).contains("No retained recording yet"));
    assert!(!run(home.path(), &["view"]).status.success());
}

#[test]
fn reports_unusable_history() {
    let home = tempfile::tempdir().expect("create temp dir");
    let runs = home.path().join("state/witnesslane/runs");
    let run_id = "11111111-1111-4111-8111-111111111111";
    completed_run(&runs, run_id, 10);
    fs::write(runs.join(run_id).join("trace.json"), b"{}").expect("write file");

    let result = run(home.path(), &[]);
    assert!(!result.status.success());
    assert!(
        String::from_utf8_lossy(&result.stderr)
            .contains("No retained recording could be validated")
    );
}

#[test]
fn ignores_uncommitted_trace() {
    let home = tempfile::tempdir().expect("create temp dir");
    let runs = home.path().join("state/witnesslane/runs");
    let run_id = "11111111-1111-4111-8111-111111111111";
    completed_run(&runs, run_id, 10);
    fs::remove_file(runs.join(run_id).join("manifest.json")).expect("remove file");

    let result = run(home.path(), &[]);
    assert!(result.status.success());
    assert!(String::from_utf8_lossy(&result.stdout).contains("No retained recording yet"));

    let older = "22222222-2222-4222-8222-222222222222";
    completed_run(&runs, older, 1);
    let result = run(home.path(), &[]);
    assert!(result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains(older));
}

#[test]
fn reports_joined_paths() {
    let home = tempfile::tempdir().expect("create temp dir");
    let supplied = "old.json/somewhere/runs/trace.json";
    let result = run(home.path(), &["view", supplied]);
    assert!(!result.status.success());
    let message = String::from_utf8_lossy(&result.stderr);
    assert!(message.contains(supplied));
    assert!(message.contains("one recording path"));
    assert!(message.contains("wl view"));
}
