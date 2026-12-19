// What: Tests CLI native race, atomic, deadline, wait-cycle, and stale-lease detectors (distinguishes atomic control, reports cross language conflict, printed diagnostic is stderr).
// Why: Verifies the Rust CLI/runtime contract for CLI native race, atomic, deadline, wait-cycle, and stale-lease detectors against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

use crate::test_cache;

fn capture(source: &str, state: &Path) -> (Value, Value) {
    capture_with_profile(source, state, true)
}

fn capture_with_profile(source: &str, state: &Path, tsan: bool) -> (Value, Value) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_wl"));
    command
        .arg(source)
        .env("XDG_STATE_HOME", state)
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY");
    if tsan {
        command.arg("--tsan");
    } else {
        command.arg("--no-tsan");
    }
    command.env("XDG_CACHE_HOME", test_cache::shared_test_cache());
    let output = command.output().expect("run command");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let path = PathBuf::from(
        String::from_utf8(output.stdout)
            .expect("decode UTF-8")
            .trim(),
    );
    let trace: Value =
        serde_json::from_slice(&fs::read(&path).expect("read file")).expect("parse JSON");
    let manifest: Value = serde_json::from_slice(
        &fs::read(path.parent().expect("parent path").join("manifest.json")).expect("read file"),
    )
    .expect("parse JSON");
    assert_eq!(trace["schemaVersion"], if tsan { 5 } else { 3 });
    assert_eq!(trace["timeline"]["runId"], manifest["runId"]);
    (trace, manifest)
}

#[test]
#[ignore = "requires the qualified local nightly, Clang, and TSan standard library"]
fn distinguishes_atomic_control() {
    let state = tempfile::tempdir().expect("create temp dir");
    let (racing, race_manifest) = capture("tests/fixtures/native/race/two-cell.c", state.path());
    assert_eq!(
        race_manifest["detector"]["observation"]["channel"],
        "reported"
    );
    assert!(
        racing["reports"]
            .as_array()
            .expect("expected JSON array")
            .iter()
            .any(|report| report["kind"] == "data-race")
    );
    assert_eq!(race_manifest["execution"]["code"], "66");

    let (atomic, atomic_manifest) =
        capture("tests/fixtures/native/race/two-cell-atomic.c", state.path());
    assert_eq!(
        atomic_manifest["detector"]["observation"]["channel"],
        "no-report"
    );
    assert_eq!(atomic_manifest["execution"]["code"], "0");
    assert_eq!(
        atomic["reports"]
            .as_array()
            .expect("expected JSON array")
            .as_slice(),
        &[] as &[Value]
    );
}

#[test]
#[ignore = "requires the qualified local nightly, Clang, and TSan standard library"]
fn reports_cross_language_conflict() {
    let state = tempfile::tempdir().expect("create temp dir");
    let (trace, manifest) = capture(
        "tests/fixtures/native/race/cross-language-race.c",
        state.path(),
    );
    assert_eq!(manifest["detector"]["observation"]["channel"], "reported");
    let diagnostic = trace["rawChannels"]["tsan"]["text"]
        .as_str()
        .expect("expected JSON string");
    assert!(diagnostic.contains("source.c:"));
    assert!(diagnostic.contains("source.rs:"));
    assert_eq!(trace["rawChannels"]["tsan"]["truncated"], false);
    assert!(
        trace["reports"]
            .as_array()
            .expect("expected JSON array")
            .iter()
            .any(|report| report["kind"] == "data-race")
    );
}

#[test]
#[ignore = "requires the qualified local nightly, Clang, and TSan standard library"]
fn printed_diagnostic_is_stderr() {
    let state = tempfile::tempdir().expect("create temp dir");
    let (trace, manifest) = capture(
        "tests/fixtures/native/review/printed-diagnostic.c",
        state.path(),
    );
    assert_eq!(manifest["execution"]["code"], "0");
    assert_eq!(manifest["detector"]["status"], "incomplete");
    assert!(
        trace["output"]["stderr"]
            .as_str()
            .expect("expected JSON string")
            .contains("WARNING: ThreadSanitizer")
    );
    assert_eq!(trace["rawChannels"]["tsan"]["text"], "");
    assert_eq!(
        trace["reports"]
            .as_array()
            .expect("expected JSON array")
            .as_slice(),
        &[] as &[Value]
    );
}

#[test]
#[ignore = "requires the qualified local nightly, Clang, and TSan standard library"]
fn rejects_detector_startup_hook() {
    let state = tempfile::tempdir().expect("create temp dir");
    let fixture = tempfile::tempdir().expect("create temp dir");
    let source = fixture.path().join("defaults.c");
    let mut text = fs::read_to_string("tests/fixtures/native/race/cross-language-race.c")
        .expect("read file as UTF-8");
    text.push_str("\nconst char *__tsan_default_options(void) { return \"log_exe_name=1:log_suffix=.txt\"; }\n");
    fs::write(&source, text).expect("write file");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg(source)
        .arg("--tsan")
        .env("XDG_STATE_HOME", state.path())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .output()
        .expect("run command");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("sanitizer startup hook"));
    assert_eq!(output.stdout, b"");
}

#[test]
#[ignore = "requires the qualified local mixed-language TSan toolchain"]
fn race_follows_synchronization() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let path = directory.path().join("data_race.c");
    let state = tempfile::tempdir().expect("create temp dir");
    // Both versions share their filename, symbols and access sites
    let source = include_str!("../../fixtures/native/review/ticket-stamp.c");
    fs::write(&path, source).expect("write file");
    let (guarded, _) = capture(path.to_str().expect("UTF-8 path"), state.path());
    assert_eq!(
        guarded["reports"]
            .as_array()
            .expect("expected JSON array")
            .as_slice(),
        &[] as &[Value]
    );
    assert_eq!(guarded["rawChannels"]["tsan"]["text"], "");

    // Remove the common lock while leaving the observed operations in place
    let unlocked = source.replace("#define GUARD_TICKET 1", "#define GUARD_TICKET 0");
    fs::write(&path, unlocked).expect("write file");
    let (racing, _) = capture(path.to_str().expect("UTF-8 path"), state.path());
    let reports = racing["reports"].as_array().expect("expected JSON array");
    assert!(reports.iter().any(|report| report["kind"] == "data-race"));
    assert_ne!(guarded["timeline"]["runId"], racing["timeline"]["runId"]);
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn records_stale_lease_check() {
    let state = tempfile::tempdir().expect("create temp dir");
    let (trace, manifest) = capture_with_profile(
        "tests/fixtures/native/review/aba-lease.c",
        state.path(),
        false,
    );

    assert_eq!(
        manifest["captureOptions"],
        serde_json::json!({"profile": "observe"})
    );
    assert_eq!(trace["observationProfile"], "observe");
    assert_eq!(manifest["execution"]["code"], "0");
    assert_eq!(trace["reports"], serde_json::json!([]));
    assert!(
        trace["output"]["stdout"]
            .as_str()
            .expect("expected JSON string")
            .contains("ownership_invariant=FAIL")
    );
    let site = trace["timeline"]["siteMap"]
        .as_array()
        .expect("expected JSON array")
        .iter()
        .find(|site| site["label"] == "stale cancellation leaves current lease active")
        .expect("recorded ownership predicate");
    let checks = trace["timeline"]["events"]
        .as_array()
        .expect("expected JSON array");
    let in_preview = checks.iter().any(|event| {
        event["siteId"] == site["id"] && event["kind"] == "check" && event["passed"] == false
    });
    let retained = trace["rawChannels"]["failedChecks"]["text"]
        .as_str()
        .expect("expected JSON string")
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("parse JSON"))
        .any(|check| check["site"] == site["id"] && check["value"] == "0" && check["extra"] == "1");
    let failed_checks_truncated = trace["rawChannels"]["failedChecks"]["truncated"]
        .as_bool()
        .unwrap_or(false);
    assert!(
        in_preview || retained || failed_checks_truncated,
        "expected the failed ownership check or explicit channel truncation"
    );
}

#[test]
#[ignore = "requires the qualified local compiler observer"]
fn captures_deadlock_after_main_pthread_exit() {
    let state = tempfile::tempdir().expect("create temp dir");
    let (trace, manifest) = capture_with_profile(
        "tests/fixtures/native/waits/zombie-wait.c",
        state.path(),
        false,
    );
    assert_eq!(manifest["execution"]["termination"], "timeout");
    assert!(
        trace["reports"]
            .as_array()
            .expect("expected JSON array")
            .is_empty(),
        "{trace}"
    );
    let snapshot = &trace["waitSnapshot"];
    assert_eq!(snapshot["runId"], trace["timeline"]["runId"]);
    assert_eq!(snapshot["producer"], "linux-futex-snapshot");
    let evidence: Value =
        serde_json::from_str(snapshot["raw"].as_str().expect("expected JSON string"))
            .expect("parse JSON");
    assert!(
        evidence["snapshot"]["tasks"]
            .as_array()
            .expect("expected JSON array")
            .iter()
            .any(|task| task["state"] == "Z"),
        "expected zombie leader task in snapshot"
    );
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn explains_mixed_coverage() {
    // A normal exit cannot replace missing evidence about the two source units
    let state = tempfile::tempdir().expect("create recording directory");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .args([
            "tests/fixtures/native/mixed/object.rs",
            "--no-tsan",
            "--no-open",
            "--verbose",
        ])
        .env("XDG_STATE_HOME", state.path())
        .output()
        .expect("run mixed control");
    let review = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{review}");
    let path = String::from_utf8(output.stdout).expect("recording path");
    let trace: Value = serde_json::from_slice(&fs::read(path.trim()).expect("recording"))
        .expect("parse recording");
    if let Some(history) = trace["launchReceipt"]["taskHistory"].as_object() {
        assert_eq!(history["producer"], "linux-perf");
        assert_eq!(
            history["threads"][0],
            trace["timeline"]["process"]["nativeId"]
        );
        assert!(review.contains("0 WitnessLane finding(s)"), "{review}");
    } else {
        assert!(review.contains("findings withheld"), "{review}");
    }
    assert_eq!(
        review.matches("Mixed compiler proof incomplete: ").count(),
        1,
        "{review}"
    );
    assert!(review.contains("missing nounwind"), "{review}");
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn guarded_callback() {
    // Both threads hold the same static Rust mutex, even when C updates the value
    let state = tempfile::tempdir().expect("create recording directory");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .args([
            "tests/fixtures/native/mixed/control.rs",
            "--no-tsan",
            "--no-open",
        ])
        .env("XDG_STATE_HOME", state.path())
        .output()
        .expect("record guarded callback");
    let review = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{review}");
    let path = String::from_utf8(output.stdout).expect("recording path");
    let trace: Value = serde_json::from_slice(&fs::read(path.trim()).expect("recording"))
        .expect("parse recording");
    assert_eq!(trace["output"]["stdout"], "final=11\n");
    assert!(review.contains("Data race: incomplete"), "{review}");
    assert!(!review.contains("Data race: finding"), "{review}");
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn mixed_operations() {
    // A partial process proof must preserve the observed work without issuing a clean verdict
    let state = tempfile::tempdir().expect("create recording directory");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .args([
            "tests/fixtures/native/heap/c-to-rust-calloc.c",
            "--no-tsan",
            "--no-open",
            "--verbose",
        ])
        .env_remove("WL_HEAP_FAULT")
        .env("XDG_STATE_HOME", state.path())
        .output()
        .expect("record mixed allocation");
    let review = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{review}");
    assert!(review.contains("Double free: incomplete"), "{review}");
    if review.contains("findings withheld") {
        assert!(review.contains("Recorded scope only"), "{review}");
    } else {
        assert!(review.contains("Both C and Rust executed."), "{review}");
        assert!(!review.contains("results withheld"), "{review}");
    }
    assert!(!review.contains("no-counterexample"), "{review}");
}

// Check the full capture and review path. A withheld verdict could hide a false alarm
fn ordered_recording(source: &str) -> Value {
    let state = tempfile::tempdir().expect("create recording directory");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .args([source, "--no-tsan", "--no-open", "--verbose"])
        .env("XDG_STATE_HOME", state.path())
        .output()
        .expect("record mixed synchronization");
    let review = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{review}");
    assert!(review.contains("target exited with status 0"), "{review}");
    assert!(review.contains("Data race: incomplete"), "{review}");
    assert!(
        !review.contains("Invalid mutex operation: finding"),
        "{review}"
    );
    assert!(
        !review.contains("Data race: incomplete, 0 access pairs"),
        "{review}"
    );
    assert!(!review.contains("results withheld"), "{review}");
    let path = String::from_utf8(output.stdout).expect("recording path");
    serde_json::from_slice(&fs::read(path.trim()).expect("recording")).expect("parse recording")
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn condition_handoff() {
    let trace = ordered_recording("tests/fixtures/native/mixed/condition.c");
    let journal = trace["rawChannels"]["native"]["text"]
        .as_str()
        .expect("native journal");
    let mut owners = Vec::new();
    let mut starts = 0;
    let mut completed = Vec::new();
    for line in journal.lines() {
        let event: Value = serde_json::from_str(line).expect("journal entry");
        assert!(event.get("unowned").is_none(), "{event}");
        match event["kind"].as_str() {
            Some("lock-acquired") => {
                assert_eq!(event["predecessorToken"], owners.len().to_string());
                owners.push(event["tid"].as_str().expect("owner").to_owned());
            }
            Some("lock-release-start") => {
                starts += 1;
                assert_eq!(event["releaseToken"], starts.to_string());
            }
            Some("lock-released") => completed.push(
                event["releaseToken"]
                    .as_str()
                    .expect("release token")
                    .parse::<usize>()
                    .expect("numeric token"),
            ),
            _ => {}
        }
    }
    // Spurious wakeups may add acquisitions before the worker takes the gate
    assert!(owners.len() >= 3, "{owners:?}");
    assert_eq!(owners.first(), owners.last());
    assert!(owners.iter().any(|tid| tid != &owners[0]));
    // Another thread may acquire and release the gate before the wait returns
    assert_eq!(starts, owners.len());
    completed.sort_unstable();
    assert!(completed.into_iter().eq(1..=starts));
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn mixed_fences() {
    let trace = ordered_recording("tests/fixtures/native/mixed/fences.c");
    let mut orders: Vec<_> = trace["timeline"]["events"]
        .as_array()
        .expect("events")
        .iter()
        .filter(|event| event["kind"] == "atomicfence")
        .map(|event| event["fenceOrder"].as_str().expect("fence order"))
        .collect();
    orders.sort_unstable();
    assert_eq!(orders, ["acquire", "release"]);
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn rust_barrier_rounds() {
    let trace = ordered_recording("tests/fixtures/native/mixed/barrier.rs");
    let waits: Vec<_> = trace["timeline"]["events"]
        .as_array()
        .expect("events")
        .iter()
        .filter(|event| event.get("barrier").is_some())
        .collect();
    assert_eq!(waits.len(), 8);
    let count = |field, value: &str| {
        waits
            .iter()
            .filter(|event| event["barrier"][field] == value)
            .count()
    };
    assert_eq!(count("participants", "2"), 4);
    assert_eq!(count("status", "-1"), 2);
    assert_eq!(count("status", "0"), 2);
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn synchronized_accesses() {
    for fixture in ["initialize.c", "readers.c", "readers.rs"] {
        let trace = ordered_recording(&format!("tests/fixtures/native/mixed/{fixture}"));
        let events = trace["timeline"]["events"].as_array().expect("events");
        assert!(
            events.iter().any(|event| event["siteId"]
                .as_str()
                .is_some_and(|site| site.contains("-sync-"))),
            "{fixture} did not record synchronization"
        );
    }
}

#[test]
#[ignore = "requires the qualified local nightly and Clang"]
fn scoped_mutex_borrow() {
    let trace = ordered_recording("tests/fixtures/native/mixed/scoped-mutex.rs");
    let markers: Vec<_> = trace["timeline"]["events"]
        .as_array()
        .expect("events")
        .iter()
        .filter(|event| {
            event["siteId"]
                .as_str()
                .is_some_and(|site| site.starts_with("g-r-mutex-borrow-"))
        })
        .collect();
    assert_eq!(markers.len(), 2);
    assert_eq!(markers[0]["value"], markers[1]["value"]);
}
