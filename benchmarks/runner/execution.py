"""Run the same source through native recording and optional isolated TSan."""

import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .cases import Case
from .ffi import crosses_boundary
from .scoring import TSAN_WARNINGS, Outcome, exited_zero, score_native, score_tsan


@dataclass(frozen=True)
class Result:
    case: Case
    primary: Outcome
    tsan: Outcome | None
    detail: str = ""
    ffi: bool = False
    exited_zero: bool = False


def command(case: Case, cli: str, deadline: int, tsan: bool) -> list[str]:
    compare = tsan and case.family == "Data race"
    return [
        cli,
        str(case.path),
        "--no-open",
        "--verbose",
        "--deadline",
        str(deadline),
        "--tsan-companion" if compare else "--no-tsan",
    ]


def explain(case: Case, lines: list[str]) -> str:
    # Report the first compiler rejection separately from work on retained events
    reason = next((line for line in lines if line.startswith("Mixed compiler proof incomplete:")), "")
    if "missing nounwind" in reason:
        reason = "LLVM could not rule out unwinding across calls (missing nounwind)"
    elif reason:
        reason = reason.split(": ", 1)[-1].split(": ", 1)[0].strip('"')
    for index, line in enumerate(lines):
        if not line.startswith(f"  {case.family}:"):
            continue
        # A missing launch record takes precedence over a partial compiler proof
        if "results withheld" in line:
            launch = next(
                (item for item in lines if item.startswith("Launch observation unavailable:")), ""
            )
            if launch:
                return launch
        detail = lines[index + 1] if index + 1 < len(lines) else ""
        count = re.search(r"Recorded scope only \((\d+) evaluated\)", detail)
        if count:
            return f"{count[1]} evaluated in recorded C/Rust events only. {reason}".strip()
        # Keep evidence about completed locks and ordered accesses even without a verdict
        activity = detail.removeprefix("    Both C and Rust executed. ")
        if activity.startswith(
            ("Completed lock requests:", "Qualified synchronization paths ordered ")
        ):
            return activity
        if line == "  Use after free: incomplete, 0 evaluated, 0 finding(s)":
            return f"No heap access evaluated. {reason}".strip()
        if ", 0 access pairs evaluated," in line:
            # The analyzer explains which synchronization or lifetime proof was unavailable
            return f"No access pairs evaluated. {detail.strip()}".strip()
        if "No qualified stopped-state mutex snapshot" in detail:
            return "No verified snapshot of waiting threads. " + reason
        if "A Rust mutex may have remained live" in detail:
            return "Mutex identity across idle periods is uncertain. " + reason
        return reason or line.strip()
    failures = ("Automatic review unavailable:", "Recording incomplete:")
    return next((line for line in lines if line.startswith(failures)), reason or "no qualified review")


def run(case: Case, cli: str, deadline: int, tsan: bool) -> Result:
    args = command(case, cli, deadline, tsan)
    compare = "--tsan-companion" in args
    # The CLI emits its review on stderr. Target stdout cannot supply a verdict
    process = subprocess.run(
        args,
        capture_output=True,
        text=True,
        errors="replace",
        check=False,
    )
    output = process.stderr
    if process.returncode:
        message = output.strip().splitlines()
        detail = message[-1] if message else f"wl exited with status {process.returncode}"
        return Result(case, Outcome.ERROR, Outcome.ERROR if compare else None, detail)
    native = score_native(case, output)
    companion = score_tsan(case, output) if compare else None
    lines = output.splitlines()
    details = []
    if native == Outcome.INCONCLUSIVE:
        details.append(explain(case, output.partition("Native recording:")[0].splitlines()))
    if companion == Outcome.INCONCLUSIVE:
        # Preserve the raw diagnostic count without awarding a detection
        diagnostic = next((line for line in lines if line.startswith("TSan: ")), None)
        warning = next((line for line in lines if line.startswith(TSAN_WARNINGS)), None)
        details.append(" ".join(filter(None, (diagnostic, warning))) or "no qualified TSan review")
    # Only the recording named by the CLI can establish eligibility for the FFI suite
    ffi = crosses_boundary(case.path, Path(process.stdout.strip()))
    if not ffi:
        details.append(f"Unverified FFI call (review returned {native})")
        if native != Outcome.INCONCLUSIVE:
            native = Outcome.ERROR
    # A successful CLI invocation may have recorded a timeout or a failed target
    return Result(case, native, companion, " | ".join(details), ffi, exited_zero(output) is True)
