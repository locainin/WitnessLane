// Formats the canonical recording review for the command line
// Keeps raw diagnostic channels from becoming unqualified verdicts

use serde::Deserialize;
use serde_json::Value;

// This boundary prints one fixed product contract, not arbitrary helper output
const CHECKS: [(&str, &str, Option<&str>); 6] = [
    ("heap-use-after-free", "Use after free", None),
    ("double-free", "Double free", None),
    ("invalid-free", "Invalid free", None),
    ("data-race", "Data race", Some("ordered-address-pairs")),
    ("invalid-mutex-operation", "Invalid mutex operation", None),
    (
        "mutex-deadlock",
        "Mutex deadlock",
        Some("sampled-mutex-wait-edges"),
    ),
];

pub struct ReviewOutput {
    pub lines: Vec<String>,
    pub has_finding: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    findings: u64,
    independent_findings: u64,
    external_findings: u64,
    check_failures: u64,
    process_status: ProcessStatus,
    finding_qualifications: Vec<FindingQualification>,
    checks: Vec<Check>,
    evidence_incomplete: bool,
    analysis_incomplete: bool,
    application_checks: ApplicationChecks,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum ProcessStatus {
    Incomplete,
    Complete,
    NotApplicable,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Qualification {
    Authoritative,
    ProcessUnproved,
}

#[derive(Deserialize)]
struct FindingQualification {
    origin: String,
    engine: String,
    qualification: Qualification,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    id: String,
    label: String,
    status: String,
    evaluated_occurrences: u64,
    finding_count: u64,
    reason: Option<String>,
    occurrence_kind: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ApplicationAuthority {
    Assessed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplicationChecks {
    #[serde(rename = "authority")]
    _authority: ApplicationAuthority,
    observations: u64,
    passed: u64,
    failed: u64,
    unknown: u64,
    retained_failures: u64,
}

impl ApplicationChecks {
    fn valid(&self, failures: u64) -> bool {
        self.passed
            .checked_add(self.failed)
            .and_then(|count| count.checked_add(self.unknown))
            == Some(self.observations)
            && self.failed.checked_add(self.retained_failures) == Some(failures)
    }

    fn line(&self, failures: u64, process_unproved: bool) -> String {
        if self.observations == 0 && self.retained_failures == 0 {
            return "Recorded checks: no recorded result.".to_owned();
        }
        let unknown = if self.unknown > 0 {
            format!(", {} unknown", self.unknown)
        } else {
            String::new()
        };
        let qualifier = if process_unproved {
            " · process-unproved diagnostic"
        } else {
            ""
        };
        format!(
            "Recorded checks: {} passed, {failures} failed{unknown}{qualifier}.",
            self.passed
        )
    }
}

impl Check {
    fn valid_status(&self) -> bool {
        match self.status.as_str() {
            "finding" => self.finding_count > 0 && self.evaluated_occurrences > 0,
            "no-counterexample" => {
                self.finding_count == 0 && self.evaluated_occurrences > 0 && self.reason.is_none()
            }
            "incomplete" | "unsupported" | "not-run" => {
                self.finding_count == 0 && self.reason.is_some()
            }
            _ => false,
        }
    }

    fn valid(
        &self,
        findings: u64,
        process_unproved: bool,
        expected_id: &str,
        expected_label: &str,
        allowed_occurrence_kind: Option<&str>,
    ) -> bool {
        self.id == expected_id
            && self.label == expected_label
            && self.finding_count <= findings
            && self.valid_status()
            && (!process_unproved
                || self.status == "finding"
                || (self.status == "incomplete" && self.evaluated_occurrences == 0))
            && (self.occurrence_kind.is_none()
                || (self.occurrence_kind.as_deref() == allowed_occurrence_kind
                    && self.status == "incomplete"))
    }

    fn line(&self, assessed: bool) -> String {
        if !assessed {
            return format!("  {}: {}, results withheld", self.label, self.status);
        }
        // These counts describe pairs or wait edges, not ordinary occurrences
        let unit = match (
            self.id.as_str(),
            self.status.as_str(),
            self.occurrence_kind.as_deref(),
            self.evaluated_occurrences,
        ) {
            (_, _, Some("sampled-mutex-wait-edges"), 1) => " sampled mutex wait",
            (_, _, Some("sampled-mutex-wait-edges"), _) => " sampled mutex waits",
            (_, _, Some("ordered-address-pairs"), 1) => " ordered overlapping address pair",
            (_, _, Some("ordered-address-pairs"), _) => " ordered overlapping address pairs",
            ("data-race", _, None, 1) => " access pair",
            ("data-race", _, None, _) => " access pairs",
            ("mutex-deadlock", "finding", None, 1) => " mutex wait cycle",
            ("mutex-deadlock", "finding", None, _) => " mutex wait cycles",
            _ => "",
        };
        format!(
            "  {}: {}, {}{} evaluated, {} finding(s)",
            self.label, self.status, self.evaluated_occurrences, unit, self.finding_count
        )
    }
}

impl Summary {
    fn valid(&self) -> bool {
        // Each serialized qualification must account for exactly one finding
        let mut independent = 0_u64;
        let mut authoritative_independent = 0_u64;
        let mut external = 0_u64;
        let mut failures = 0_u64;
        for item in &self.finding_qualifications {
            if self.process_status != ProcessStatus::Incomplete
                && item.qualification != Qualification::Authoritative
            {
                return false;
            }
            match (item.origin.as_str(), item.engine.as_str()) {
                ("native-analysis" | "detector-report", "witnesslane") => {
                    independent += 1;
                    if item.qualification == Qualification::Authoritative {
                        authoritative_independent += 1;
                    }
                }
                ("detector-report" | "lock-evidence", "external-detector") => {
                    if self.process_status == ProcessStatus::Incomplete
                        && item.qualification != Qualification::ProcessUnproved
                    {
                        return false;
                    }
                    external += 1;
                }
                ("recorded-check", "witnesslane") => {
                    if self.process_status == ProcessStatus::Incomplete
                        && item.qualification != Qualification::ProcessUnproved
                    {
                        return false;
                    }
                    failures += 1;
                }
                _ => return false,
            }
        }
        if independent != self.independent_findings
            || external != self.external_findings
            || failures != self.check_failures
            || independent
                .checked_add(external)
                .and_then(|count| count.checked_add(failures))
                != Some(self.findings)
            || !self.application_checks.valid(self.check_failures)
            || self.checks.len() != CHECKS.len()
            || self.process_status == ProcessStatus::NotApplicable
            || (self.process_status == ProcessStatus::Incomplete && !self.evidence_incomplete)
        {
            return false;
        }
        let process_unproved = self.process_status == ProcessStatus::Incomplete;
        let mut incomplete = false;
        let mut check_findings = 0_u64;
        for (check, (id, label, occurrence_kind)) in self.checks.iter().zip(CHECKS) {
            if !check.valid(
                authoritative_independent,
                process_unproved,
                id,
                label,
                occurrence_kind,
            ) {
                return false;
            }
            let Some(total) = check_findings.checked_add(check.finding_count) else {
                return false;
            };
            check_findings = total;
            incomplete |= check.status != "no-counterexample" && check.reason.is_some();
        }
        incomplete == self.analysis_incomplete && check_findings == authoritative_independent
    }

    fn detector_consistent(&self, detector: &str) -> bool {
        match detector {
            "disabled" | "no-report" => self.external_findings == 0,
            "reported" => self.external_findings > 0,
            "runtime-failure" | "incomplete" => true,
            _ => false,
        }
    }
}

pub const fn deadline_line(review_has_finding: Option<bool>) -> Option<&'static str> {
    match review_has_finding {
        Some(false) => Some(
            "No qualified finding was established before the deadline. Replay shows partial observations.",
        ),
        None => Some(
            "Finding status is unavailable because automatic review did not complete or withheld evidence. Replay shows partial observations.",
        ),
        Some(true) => None,
    }
}

// Keep channel and process claims separate when printing detector results
pub fn detector_observation_lines(
    observation: &Value,
    process_status: &str,
    detector_status: &str,
) -> Option<Vec<String>> {
    let channel = observation["channel"].as_str()?;
    let termination = observation["termination"].as_str()?;
    let truncated = observation["truncated"].as_bool()?;
    if !matches!(process_status, "complete" | "incomplete")
        || !matches!(termination, "exited" | "signaled" | "timeout" | "unknown")
    {
        return None;
    }
    let label = match channel {
        "disabled" => "",
        "unavailable" => "TSan channel: unavailable.",
        "runtime-failure" => "TSan channel: runtime failure.",
        "incomplete" => "TSan channel: incomplete.",
        "reported" => "TSan channel: report captured.",
        "no-report" => "TSan channel: no report captured.",
        _ => return None,
    };
    let expected =
        if process_status == "incomplete" && !matches!(channel, "disabled" | "runtime-failure") {
            "incomplete"
        } else {
            channel
        };
    if detector_status != expected {
        return None;
    }
    if channel == "disabled" {
        return Some(Vec::new());
    }
    let mut lines = vec![label.to_owned()];
    if truncated {
        lines.push("TSan output was truncated.".to_owned());
    }
    if termination == "timeout" {
        lines.push("TSan run timed out.".to_owned());
    }
    if process_status == "incomplete" {
        lines.push(
            "TSan process coverage is unproved; retained reports are diagnostics.".to_owned(),
        );
    }
    Some(lines)
}

fn invalid_summary_output(detail: &str, verbose: bool) -> ReviewOutput {
    if verbose {
        eprintln!("wl: invalid review summary: {detail}");
    }
    ReviewOutput {
        lines: vec!["Automatic review unavailable: invalid review summary.".to_owned()],
        has_finding: None,
    }
}

pub fn review_output_for_terminal(value: &Value, detector: &str, verbose: bool) -> ReviewOutput {
    let summary = match Summary::deserialize(value) {
        Ok(summary) if summary.valid() && summary.detector_consistent(detector) => summary,
        Ok(summary) => {
            let reason = if summary.valid() {
                "detector counts inconsistent with profile."
            } else {
                "summary invariants failed."
            };
            return invalid_summary_output(reason, verbose);
        }
        Err(error) => return invalid_summary_output(&error.to_string(), verbose),
    };
    let process_unproved = summary.process_status == ProcessStatus::Incomplete;
    let authoritative_independent: u64 =
        summary.checks.iter().map(|check| check.finding_count).sum();
    let unproved_independent = summary
        .independent_findings
        .saturating_sub(authoritative_independent);
    let mut lines = Vec::new();
    if !process_unproved || authoritative_independent > 0 {
        if unproved_independent > 0 {
            lines.push(format!(
                "Automatic review: {authoritative_independent} WitnessLane finding(s) ({unproved_independent} additional process-unproved diagnostic(s))."
            ));
        } else {
            lines.push(format!(
                "Automatic review: {authoritative_independent} WitnessLane finding(s)."
            ));
        }
    } else if unproved_independent > 0 {
        lines.push(format!(
            "Automatic review: {unproved_independent} WitnessLane process-unproved diagnostic(s)."
        ));
    } else {
        lines.push("Automatic review: findings withheld; raw diagnostics only.".to_owned());
    }
    if detector == "disabled" {
        lines.push("TSan not run in this recording".to_owned());
    } else if process_unproved {
        lines.push(format!(
            "TSan: {} process-unproved diagnostic(s).",
            summary.external_findings
        ));
    } else {
        lines.push(format!(
            "TSan: {} retained race report(s).",
            summary.external_findings
        ));
    }
    let mut omitted_reasons = false;
    for check in &summary.checks {
        let assessed = !process_unproved || check.status == "finding";
        lines.push(check.line(assessed));
        if let Some(reason) = &check.reason {
            if verbose {
                lines.push(format!("    {reason}"));
            } else {
                omitted_reasons = true;
            }
        }
    }
    if summary.evidence_incomplete {
        lines.push("Automatic review: capture evidence is incomplete.".to_owned());
    }
    if summary.analysis_incomplete {
        if omitted_reasons {
            lines.push(
                "Coverage is partial (pass --verbose or open the viewer's Review tab for per-check coverage details)."
                    .to_owned(),
            );
        } else {
            lines.push(
                "Coverage is partial. See the evaluated counts and exclusions for each check."
                    .to_owned(),
            );
        }
    }
    lines.push(
        summary
            .application_checks
            .line(summary.check_failures, process_unproved),
    );
    let has_finding = if authoritative_independent > 0 {
        Some(true)
    } else if !process_unproved {
        Some(summary.findings > 0)
    } else {
        None
    };
    ReviewOutput { lines, has_finding }
}
