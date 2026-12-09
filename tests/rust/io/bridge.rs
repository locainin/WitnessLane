// Tests requests sent to the bundled parser bridge
// Uses small mixed-language source inputs
// Checks accepted plans and invalid request handling

use serde_json::json;
use witnesslane::bridge::Bridge;

#[test]
fn detects_unlabeled_mixed_source() {
    let bridge = Bridge::new().expect("operation should succeed");
    let request = json!({ "op": "plan", "source": "int add(void);\nint main(void) { return add(); }\n/*\n#[unsafe(no_mangle)] pub extern \"C\" fn add() -> i32 { 0 }\n*/\n",
        "runId": "11111111-1111-4111-8111-111111111111", "inspectionId": "22222222-2222-4222-8222-222222222222" });
    let response = bridge.request(&request).expect("operation should succeed");

    assert_eq!(response["ok"], true);
    assert_eq!(response["plan"]["host"], "c");
    assert!(
        response["plan"]["units"]["rust"]
            .as_str()
            .expect("expected JSON string")
            .contains("fn add")
    );
}

#[test]
fn rejects_unrecognized_request() {
    let bridge = Bridge::new().expect("expected JSON string");
    let response = bridge
        .request(&json!({ "op": "unsupported" }))
        .expect("operation should succeed");

    assert_eq!(response["ok"], false);
}

#[test]
fn validates_recordings() {
    let bridge = Bridge::new().expect("operation should succeed");
    let bytes =
        std::fs::read("tests/fixtures/recordings/native-findings/c-lost-update-recording.json")
            .expect("read file");
    let recording: serde_json::Value = serde_json::from_slice(&bytes).expect("parse JSON");
    assert_eq!(
        bridge
            .request(&json!({"op":"validate", "recording":recording}))
            .expect("parse JSON bytes")["ok"],
        true
    );
    assert_eq!(
        bridge
            .request(&json!({"op":"validate", "recording":{}}))
            .expect("operation should succeed")["ok"],
        false
    );
}

#[test]
fn keeps_unproved_detector_reports_as_diagnostics() {
    let bridge = Bridge::new().expect("operation should succeed");
    let source = "int main(void) { return 0; }\n";
    let planned = bridge
        .request(&json!({ "op":"plan", "source":source,
            "runId":"11111111-1111-4111-8111-111111111111",
            "inspectionId":"22222222-2222-4222-8222-222222222222",
            "captureOptions":{"profile":"observe-tsan"} }))
        .expect("operation should succeed");
    assert_eq!(planned["ok"], true);
    let plan = &planned["plan"];
    let prepared = bridge
        .request(&json!({"op":"prepare", "plan":plan, "mode":"compiler"}))
        .expect("operation should succeed");
    assert_eq!(prepared["ok"], true);
    let report = "WARNING: ThreadSanitizer: data race (pid=123)\n  Write of size 4 at 0x1234 by thread T1:\n  Previous read of size 4 at 0x1234 by main thread:\nSUMMARY: ThreadSanitizer: data race\n";
    for (termination, code, diagnostic, reports, stderr, truncated, channel) in [
        ("exited", Some("0"), "", 0, "", false, "no-report"),
        ("exited", Some("1"), "", 0, "", false, "incomplete"),
        ("exited", Some("66"), report, 1, "", false, "reported"),
        ("timeout", None, report, 1, "", false, "incomplete"),
        (
            "exited",
            Some("0"),
            "",
            0,
            "FATAL: ThreadSanitizer: failed",
            false,
            "runtime-failure",
        ),
        ("exited", Some("0"), "", 0, "", true, "incomplete"),
    ] {
        let response = bridge.request(&json!({"op":"normalize", "plan":plan, "mode":"compiler",
            "profile":"observe-tsan", "compilerInventory":{"sites":[],"skipped":[]},
            "compilerSources":{"pass":"pass","bridge":"bridge"},
            "sources":[{"id":"c","text":prepared["adapted"]["source"]["c"],"file":"/job/source.c"}],
            "toolchain":"test", "runResult":{"command":["program"],
                "execution":{"pid":"123","termination":termination,"code":code,"signal":null,"elapsedNs":"1"},
                "stdout":"","stderr":stderr,"raw":"","stdoutTruncated":false,"stderrTruncated":truncated,
                "rawTruncated":false,"controlledStop":false,"tsan":{"text":diagnostic,"truncated":false}}})).expect("operation should succeed");
        assert_eq!(response["ok"], true, "{response}");
        assert_eq!(
            response["detectorStatus"],
            if channel == "runtime-failure" {
                "runtime-failure"
            } else {
                "incomplete"
            },
            "{termination} {code:?}"
        );
        assert_eq!(
            response["detectorObservation"],
            json!({"channel":channel,"termination":termination,"truncated":truncated})
        );
        assert_eq!(response["processStatus"], "incomplete");
        assert_eq!(
            response["recording"]["reports"]
                .as_array()
                .expect("expected JSON array")
                .len(),
            reports
        );
        let review = bridge
            .request(&json!({"op":"review", "recording":response["recording"]}))
            .expect("operation should succeed");
        assert_eq!(review["findings"], reports, "{review}");
        assert_eq!(review["externalFindings"], reports, "{review}");
        assert_eq!(review["processStatus"], "incomplete", "{review}");
        assert_eq!(review["evidenceIncomplete"], true, "{review}");
        assert_eq!(
            review["applicationChecks"]["authority"], "assessed",
            "{review}"
        );
        assert_eq!(
            review["applicationChecks"]["coverage"], "incomplete",
            "{review}"
        );
        let qualifications = review["findingQualifications"]
            .as_array()
            .expect("expected JSON array");
        assert_eq!(qualifications.len(), reports, "{review}");
        assert!(
            qualifications
                .iter()
                .all(|item| item["qualification"] == "process-unproved"),
            "{review}"
        );
    }
}

#[test]
fn accepts_large_validation_request() {
    let bridge = Bridge::new().expect("operation should succeed");
    let recording = json!({"text": "x".repeat(16 * 1024 * 1024)});
    let response = bridge
        .request(&json!({"op":"validate", "recording":recording}))
        .expect("operation should succeed");
    assert_eq!(response["ok"], false);
    assert_eq!(response["code"], "HELPER_ERROR");
}
