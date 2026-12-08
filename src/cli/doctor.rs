// Runs the local observer smoke test used by the doctor command
// Verifies that one compiled read and write reach the recorder

use std::io;
use std::process::Command;
use std::time::Duration;

use serde_json::{Value, json};
use witnesslane::bridge::Bridge;
use witnesslane::compile::{Builder, CompilerTools};
use witnesslane::process::{self, Limits, Termination};
use witnesslane::toolchain::{CaptureProfile, Toolchain};

pub fn check_observer() -> io::Result<String> {
    let toolchain = Toolchain::discover_for(false, CaptureProfile::Observe)?;
    let tools = CompilerTools::discover()?;
    let bridge = Bridge::new()?;
    let source = "int main(void) { volatile unsigned value = 7; value++; return value != 8; }\n";
    let planned = bridge.request(&json!({ "op":"plan", "source":source,
        "runId":uuid::Uuid::new_v4().to_string(), "inspectionId":uuid::Uuid::new_v4().to_string(),
        "targetEnv":[], "captureOptions":{"profile":"observe"} }))?;
    if planned["ok"] != true {
        return Err(io::Error::other("The source planner smoke test failed"));
    }
    let prepared =
        bridge.request(&json!({ "op":"prepare", "plan":planned["plan"], "mode":"compiler" }))?;
    if prepared["ok"] != true || !prepared["probeDiagnostic"].is_null() {
        return Err(io::Error::other(
            "The source instrumentation smoke test failed",
        ));
    }
    let work = tempfile::Builder::new()
        .prefix("witnesslane-doctor-")
        .tempdir()?;
    let mut builder = Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe);
    builder.stage_helpers()?;
    builder.helpers(false)?;
    let adapted = prepared["adapted"]["source"]["c"]
        .as_str()
        .filter(|text| !text.is_empty())
        .ok_or_else(|| {
            io::Error::other("The source instrumentation smoke test returned no C source")
        })?;
    std::fs::write(work.path().join("source.c"), adapted)?;
    let (program, _) = builder.compiler_target(
        "c",
        true,
        false,
        &tools,
        &prepared["compilerFocus"],
        &prepared["adapted"],
    )?;
    let mut command = Command::new(program);
    command
        .current_dir(work.path())
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", work.path())
        .env("TMPDIR", work.path())
        .env("LANG", "C");
    let result = process::run_recorded(
        command,
        Limits {
            deadline: Duration::from_secs(5),
            output_bytes: 4096,
        },
        65536,
        4096,
    )?;
    if result.termination == Termination::Canceled {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "The compiler observer smoke capture was canceled",
        ));
    }
    if result.termination != Termination::Exited(0) || result.truncated.raw() {
        return Err(io::Error::other(
            "The compiler observer smoke capture failed",
        ));
    }
    let mut reads = std::collections::BTreeSet::new();
    let mut writes = std::collections::BTreeSet::new();
    for line in result
        .raw
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
    {
        let event: Value = serde_json::from_slice(line)
            .map_err(|_| io::Error::other("The observer smoke test produced an invalid event"))?;
        let Some(address) = event["extra"].as_str().filter(|address| *address != "0") else {
            continue;
        };
        if event["kind"] == "valueread" && event["value"] == "7" {
            reads.insert(address.to_owned());
        } else if event["kind"] == "valuewrite" && event["value"] == "8" {
            writes.insert(address.to_owned());
        }
    }
    if reads.is_disjoint(&writes) {
        return Err(io::Error::other(
            "The compiler observer smoke capture failed",
        ));
    }
    Ok(toolchain.identity())
}
