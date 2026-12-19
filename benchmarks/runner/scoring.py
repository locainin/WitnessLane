"""Interpret the qualified review printed by src/capture/review_output.rs."""

import re
from enum import StrEnum

from .cases import FAMILIES, Case


class Outcome(StrEnum):
    DETECTED = "DETECTED"
    MISSED = "MISSED"
    CLEAN = "CLEAN"
    NO_ALARM = "NO_ALARM"
    FALSE_POSITIVE = "FALSE_POSITIVE"
    INCONCLUSIVE = "INCONCLUSIVE"
    ERROR = "ERROR"
    # Observations from workloads outside a specialist's supported defect families
    NO_REPORT = "NO_REPORT"
    OTHER_REPORT = "OTHER_REPORT"
    STOPPED = "STOPPED"
    UNSUPPORTED = "UNSUPPORTED"


SUMMARY = re.compile(
    r"Automatic review: (\d+) WitnessLane finding\(s\)"
    r"(?: \(\d+ additional process-unproved diagnostic\(s\)\))?\."
)
ROW = re.compile(
    r"  ([^:]+): (finding|no-counterexample|incomplete|unsupported|not-run), "
    r"(?:(\d+)(?: access pairs?| ordered overlapping address pairs?|"
    r" sampled mutex waits?| mutex wait cycles?)?"
    r" evaluated, (\d+) finding\(s\)|results withheld)"
)


def exited_zero(output: str) -> bool | None:
    """Return the native target's exit result, or None for a missing or ambiguous record."""
    # The companion runs a separate execution and may have its own review error
    native = output.partition("Native recording:")[0]
    records = [line for line in native.splitlines() if line.startswith("Recording ready: target ")]
    if len(records) != 1:
        return None
    return records[0] == "Recording ready: target exited with status 0"


def score_native(case: Case, output: str) -> Outcome:
    native = output.partition("Native recording:")[0]
    lines = native.splitlines()
    summaries = [match for line in lines if (match := SUMMARY.fullmatch(line))]
    completed = exited_zero(native)
    if len(summaries) != 1 or completed is None or "Recording incomplete:" in native:
        return Outcome.INCONCLUSIVE

    # Require all six distinct rows so a truncated review cannot hide a false alarm
    rows: dict[str, str] = {}
    total = 0
    observed = False
    for index, line in enumerate(lines):
        match = ROW.fullmatch(line)
        if not match:
            continue
        family, status, evaluated, count = match.groups()
        if family in rows or family not in FAMILIES.values():
            return Outcome.INCONCLUSIVE
        findings = int(count or 0)
        if (status == "finding") != (findings > 0):
            return Outcome.INCONCLUSIVE
        if status in {"finding", "no-counterexample"} and not int(evaluated or 0):
            return Outcome.INCONCLUSIVE
        # Bind the mixed execution evidence to the labeled check, never a neighboring row
        if family == case.family and index + 1 < len(lines):
            detail = lines[index + 1]
            observed = detail.startswith("    Both C and Rust executed. ") and (
                (status == "incomplete" and int(evaluated or 0) > 0)
                or (
                    family == "Data race"
                    and status == "incomplete"
                    and evaluated == "0"
                    and re.match(
                        r"    Both C and Rust executed\. No conflicting address overlap across "
                        r"threads in (?:[2-9]|[1-9]\d+) accesses\.",
                        detail,
                    )
                    is not None
                )
            )
        rows[family] = status
        total += findings
    if len(rows) != len(FAMILIES) or total != int(summaries[0][1]):
        return Outcome.INCONCLUSIVE

    # A retained finding can survive partial evidence, including a blocked target
    if case.control and total:
        return Outcome.FALSE_POSITIVE
    if rows[case.family] == "finding":
        return Outcome.DETECTED
    if (
        not completed
        or "Automatic review: capture evidence is incomplete." in native
        or "results withheld" in native
        or "process-unproved diagnostic(s)" in native
    ):
        return Outcome.INCONCLUSIVE
    if rows[case.family] != "no-counterexample":
        return Outcome.NO_ALARM if case.control and observed else Outcome.INCONCLUSIVE
    return Outcome.CLEAN if case.control else Outcome.MISSED


TSAN_WARNINGS = (
    "TSan evidence is ",
    "TSan companion incomplete:",
    "Requested TSan companion ",
    "TSan output was truncated.",
    "TSan run timed out.",
    "TSan process coverage is unproved",
    "TSan channel: unavailable.",
    "TSan channel: runtime failure.",
    "TSan channel: incomplete.",
)


def score_tsan(case: Case, output: str) -> Outcome:
    # A raw channel notification or process-unproved diagnostic carries no credit
    runs = re.findall(r"^TSan companion: target exited with status (\d+)$", output, re.M)
    reports = re.findall(r"^TSan: (\d+) retained race report\(s\)\.$", output, re.M)
    if (
        len(runs) != 1
        or len(reports) != 1
        or any(line.startswith(TSAN_WARNINGS) for line in output.splitlines())
    ):
        return Outcome.INCONCLUSIVE
    if int(reports[0]):
        return Outcome.FALSE_POSITIVE if case.control else Outcome.DETECTED
    if runs[0] != "0":
        return Outcome.INCONCLUSIVE
    return Outcome.CLEAN if case.control else Outcome.MISSED
