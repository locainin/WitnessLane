// What: Verifies that CLI claims come only from the canonical recording review (formats bridge review without process proof, withholds fixture reviews without independent launch proof, formats canonical review models).
// Why: Verifies the Rust CLI/runtime contract to verify that CLI claims come only from the canonical recording review against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use crate::review_output_impl::{
    ReviewOutput, deadline_line, detector_observation_lines, review_output_for_terminal,
};
use serde_json::{Value, json};

// Synthetic authoritative fixtures supply a qualification for every counted result
fn review_output(input: &Value, detector: &str) -> ReviewOutput {
    let mut value = input.clone();
    if value.get("synthetic").is_some() && value.get("processStatus").is_none() {
        value["processStatus"] = json!("complete");
        let mut qualifications = Vec::new();
        for (field, origin, engine) in [
            ("independentFindings", "native-analysis", "witnesslane"),
            ("externalFindings", "detector-report", "external-detector"),
            ("checkFailures", "recorded-check", "witnesslane"),
        ] {
            for _ in 0..value[field].as_u64().unwrap_or(0).min(100) {
                qualifications.push(
                    json!({"origin": origin, "engine": engine, "qualification": "authoritative"}),
                );
            }
        }
        value["findingQualifications"] = json!(qualifications);
    }
    review_output_for_terminal(&value, detector, true)
}

fn summary() -> Value {
    json!({
        "synthetic": true,
        "findings": 0,
        "independentFindings": 0,
        "externalFindings": 0,
        "checkFailures": 0,
        "checks": [
            { "id": "heap-use-after-free", "label": "Use after free", "status": "not-run",
              "evaluatedOccurrences": 0, "findingCount": 0, "reason": "No qualifying operation was observed." },
            { "id": "double-free", "label": "Double free", "status": "not-run",
              "evaluatedOccurrences": 0, "findingCount": 0, "reason": "No qualifying operation was observed." },
            { "id": "invalid-free", "label": "Invalid free", "status": "not-run",
              "evaluatedOccurrences": 0, "findingCount": 0, "reason": "No qualifying operation was observed." },
            { "id": "data-race", "label": "Data race", "status": "not-run",
              "evaluatedOccurrences": 0, "findingCount": 0, "reason": "No qualifying operation was observed." },
            { "id": "invalid-mutex-operation", "label": "Invalid mutex operation", "status": "not-run",
              "evaluatedOccurrences": 0, "findingCount": 0, "reason": "No qualifying operation was observed." },
            { "id": "mutex-deadlock", "label": "Mutex deadlock", "status": "not-run",
              "evaluatedOccurrences": 0, "findingCount": 0, "reason": "No qualifying operation was observed." }
        ],
        "applicationChecks": {
            "authority": "assessed",
            "observations": 0,
            "passed": 0,
            "failed": 0,
            "unknown": 0,
            "retainedFailures": 0
        },
        "evidenceIncomplete": false,
        "analysisIncomplete": true
    })
}

#[test]
fn formats_bridge_review_without_process_proof() {
    let recording: Value = serde_json::from_slice(
        &std::fs::read("tests/fixtures/recordings/native-findings/c-lost-update-recording.json")
            .expect("read file"),
    )
    .expect("parse JSON");
    let review = witnesslane::bridge::Bridge::new()
        .expect("operation should succeed")
        .request(&json!({"op": "review", "recording": recording}))
        .expect("operation should succeed");
    assert_eq!(review["ok"], true, "{review}");
    let output = review_output(&review, "disabled");
    assert_eq!(output.has_finding, None);
    assert!(
        output
            .lines
            .iter()
            .any(|line| line == "Automatic review: findings withheld; raw diagnostics only.")
    );
    assert!(
        !output
            .lines
            .iter()
            .any(|line| line.contains("invalid review summary"))
    );
}

#[test]
fn formats_canonical_review_models() {
    // These are already-derived models, not claims about a native capture
    let script = r#"
import { reviewSummary } from './src/core/review/recording';
import { checkOutcome, finding, systemChecks, unavailable } from './src/core/review/check-registry';
const applicationChecks = { authority: 'assessed', observations: 0, passed: 0, failed: 0, unknown: 0, retainedFailures: 0 };
const summarize = (checks, findings, evidenceIncomplete) => reviewSummary({ kind: 'timeline', checks, findings,
  coverage: { applicationChecks, processBoundary: { status: "complete" } }, evidenceIncomplete, verifiedModuleLoad: false });
const race = finding('data-race', 'race-1', 'Race', []);
const sampled = { ...unavailable('incomplete', 'Other waits may be missing.', 1), occurrenceKind: 'sampled-mutex-wait-edges' };
const report = { origin: 'detector-report', engine: 'external-detector' };
process.stdout.write(JSON.stringify([
  summarize(systemChecks({ 'data-race': checkOutcome([race], 2, 'Other accesses remain unassessed.') }), [race], true),
  summarize(systemChecks({ 'mutex-deadlock': sampled }), [], false),
  summarize(systemChecks({}), [report], false)
]));
"#;
    let fixture = std::process::Command::new("bun")
        .args(["-e", script])
        .output()
        .expect("run command");
    assert!(
        fixture.status.success(),
        "{}",
        String::from_utf8_lossy(&fixture.stderr)
    );
    let summaries: Vec<Value> = serde_json::from_slice(&fixture.stdout).expect("parse JSON");
    for (summary, (detector, expected, finding)) in summaries.into_iter().zip([
        (
            "disabled",
            "  Data race: finding, 2 access pairs evaluated, 1 finding(s)",
            true,
        ),
        (
            "disabled",
            "  Mutex deadlock: incomplete, 1 sampled mutex wait evaluated, 0 finding(s)",
            false,
        ),
        ("reported", "TSan: 1 retained race report(s).", true),
    ]) {
        let output = review_output(&summary, detector);
        assert_eq!(output.has_finding, Some(finding), "{summary}");
        assert!(
            output.lines.iter().any(|line| line == expected),
            "{summary}"
        );
    }
}

#[test]
fn malformed_summary_withholds_verdicts() {
    let base = summary();
    let mut cases = Vec::new();
    let mut missing = base.clone();
    missing
        .as_object_mut()
        .expect("operation should succeed")
        .remove("findings");
    cases.push(missing);
    let mut contradictory = base.clone();
    contradictory["findings"] = json!(1);
    cases.push(contradictory);
    let mut renamed_check = base.clone();
    renamed_check["checks"][0]["id"] = json!("invented-check");
    cases.push(renamed_check);
    let mut contradictory_check = base.clone();
    contradictory_check["checks"][0]["status"] = json!("finding");
    cases.push(contradictory_check);
    let mut unsupported_finding_count = base.clone();
    unsupported_finding_count["findings"] = json!(1);
    unsupported_finding_count["independentFindings"] = json!(1);
    cases.push(unsupported_finding_count);
    let mut non_timeline = base;
    non_timeline["applicationChecks"] = Value::Null;
    cases.push(non_timeline);

    for case in cases {
        let output = review_output(&case, "no-report");
        assert!(
            output
                .lines
                .iter()
                .any(|line| line == "Automatic review unavailable: invalid review summary."),
            "{case}"
        );
        assert!(
            !output
                .lines
                .iter()
                .any(|line| line.contains("finding(s)") || line.contains("race report(s)")),
            "{case}"
        );
    }
}

#[test]
fn detector_status_matches_assessed_reports() {
    let mut reported_none = summary();
    let mut silent_report = summary();
    silent_report["findings"] = json!(1);
    silent_report["externalFindings"] = json!(1);
    for (input, detector) in [
        (&mut reported_none, "reported"),
        (&mut silent_report, "no-report"),
    ] {
        let output = review_output(input, detector);
        assert_eq!(output.has_finding, None, "{input}");
        assert!(
            output
                .lines
                .iter()
                .any(|line| line == "Automatic review unavailable: invalid review summary."),
            "{input}"
        );
    }
    // A partial detector run may still retain a separately identified report
    for detector in ["reported", "incomplete", "runtime-failure"] {
        let output = review_output(&silent_report, detector);
        assert_eq!(output.has_finding, Some(true), "{detector}");
        assert!(
            output
                .lines
                .iter()
                .any(|line| line == "TSan: 1 retained race report(s)."),
            "{detector}"
        );
    }
}

#[test]
fn assessed_check_counts_come_from_review() {
    let mut input = summary();
    input["findings"] = json!(2);
    input["checkFailures"] = json!(2);
    input["applicationChecks"] = json!({ "authority": "assessed", "observations": 4, "passed": 2,
        "failed": 1, "unknown": 1, "retainedFailures": 1 });
    let output = review_output(&input, "disabled");

    assert_eq!(output.has_finding, Some(true));
    assert!(
        output
            .lines
            .iter()
            .any(|line| line == "Recorded checks: 2 passed, 2 failed, 1 unknown.")
    );
}

#[test]
fn deadline_message_preserves_review_authority() {
    assert_eq!(
        deadline_line(Some(false)),
        Some(
            "No qualified finding was established before the deadline. Replay shows partial observations."
        )
    );
    assert_eq!(deadline_line(Some(true)), None);
    assert_eq!(
        deadline_line(None),
        Some(
            "Finding status is unavailable because automatic review did not complete or withheld evidence. Replay shows partial observations."
        )
    );
}

#[test]
fn process_unproved_diagnostics_do_not_set_finding_status() {
    let mut input = summary();
    input["findings"] = json!(3);
    input["independentFindings"] = json!(1);
    input["externalFindings"] = json!(1);
    input["checkFailures"] = json!(1);
    input["processStatus"] = json!("incomplete");
    input["findingQualifications"] = json!([
        {"origin":"native-analysis","engine":"witnesslane","qualification":"process-unproved"},
        {"origin":"detector-report","engine":"external-detector","qualification":"process-unproved"},
        {"origin":"recorded-check","engine":"witnesslane","qualification":"process-unproved"}
    ]);
    input["evidenceIncomplete"] = json!(true);
    input["applicationChecks"] = json!({ "authority": "assessed", "observations": 1, "passed": 0,
        "failed": 1, "unknown": 0, "retainedFailures": 0 });
    for check in input["checks"]
        .as_array_mut()
        .expect("operation should succeed")
    {
        check["status"] = json!("incomplete");
    }
    let output = review_output(&input, "reported");
    assert_eq!(output.has_finding, None, "{input}");
    assert!(
        output.lines.iter().any(|line| line.contains('1')
            && line.contains("process-unproved")
            && line.contains("WitnessLane")),
        "{:?}",
        output.lines
    );
    assert!(
        output.lines.iter().any(|line| line.contains('1')
            && line.contains("process-unproved")
            && line.contains("TSan")),
        "{:?}",
        output.lines
    );
    assert!(
        output.lines.iter().any(|line| line.contains('1')
            && line.contains("process-unproved")
            && line.contains("check")),
        "{:?}",
        output.lines
    );
    assert!(
        deadline_line(output.has_finding)
            .expect("operation should succeed")
            .contains("unavailable")
    );
}

#[test]
fn detector_outcomes_keep_process_qualification() {
    let failures = json!({"channel":"runtime-failure","termination":"timeout","truncated":true});
    let lines = detector_observation_lines(&failures, "incomplete", "runtime-failure")
        .expect("operation should succeed");
    assert!(
        lines
            .iter()
            .any(|line| line == "TSan channel: runtime failure.")
    );
    assert!(
        lines
            .iter()
            .any(|line| line == "TSan output was truncated.")
    );
    assert!(lines.iter().any(|line| line == "TSan run timed out."));
    assert!(
        lines
            .iter()
            .any(|line| line.contains("process coverage is unproved"))
    );
    let invalid = json!({"channel":"no-report","termination":"exited","truncated":false});
    assert!(detector_observation_lines(&invalid, "incomplete", "no-report").is_none());
}

#[test]
fn accepts_two_axis_authoritative_finding_with_incomplete_process_status() {
    let mut input = summary();
    input["processStatus"] = json!("incomplete");
    input["evidenceIncomplete"] = json!(true);
    input["analysisIncomplete"] = json!(true);
    for check in input["checks"]
        .as_array_mut()
        .expect("operation should succeed")
    {
        check["status"] = json!("incomplete");
    }
    input["checks"][0]["status"] = json!("finding");
    input["checks"][0]["evaluatedOccurrences"] = json!(2);
    input["checks"][0]["findingCount"] = json!(1);
    input["findings"] = json!(1);
    input["independentFindings"] = json!(1);
    input["findingQualifications"] = json!([
        {"origin":"native-analysis","engine":"witnesslane","qualification":"authoritative"}
    ]);
    let output = review_output(&input, "disabled");
    assert_eq!(output.has_finding, Some(true), "{:?}", output.lines);
    assert!(
        output
            .lines
            .iter()
            .any(|line| line == "  Use after free: finding, 2 evaluated, 1 finding(s)"),
        "{:?}",
        output.lines
    );

    // Zero-finding checks cannot claim no-counterexample while processStatus is incomplete
    let mut invalid = input.clone();
    invalid["checks"][1]["status"] = json!("no-counterexample");
    invalid["checks"][1]["evaluatedOccurrences"] = json!(1);
    let rejected = review_output(&invalid, "disabled");
    assert_eq!(rejected.has_finding, None);
    assert!(
        rejected
            .lines
            .iter()
            .any(|line| line.contains("invalid review summary")),
        "{:?}",
        rejected.lines
    );
}

#[test]
fn compact_terminal_output_hides_verbose_reasons_until_requested() {
    let mut prepared = summary();
    prepared["processStatus"] = json!("complete");
    prepared["findingQualifications"] = json!([]);

    let compact = review_output_for_terminal(&prepared, "disabled", false);
    assert_eq!(compact.has_finding, Some(false));
    assert!(
        compact
            .lines
            .iter()
            .any(|line| line == "  Use after free: not-run, 0 evaluated, 0 finding(s)")
    );
    assert!(
        !compact
            .lines
            .iter()
            .any(|line| line.contains("No qualifying operation was observed."))
    );
    assert!(
        compact
            .lines
            .iter()
            .any(|line| line.contains("pass --verbose"))
    );

    let verbose = review_output_for_terminal(&prepared, "disabled", true);
    assert!(
        verbose
            .lines
            .iter()
            .any(|line| line.contains("No qualifying operation was observed."))
    );
}
