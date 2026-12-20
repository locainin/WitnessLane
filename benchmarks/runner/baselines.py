"""Separate supported defect verdicts from observations on other workloads."""

import os
import re
import subprocess
import tempfile
from pathlib import Path

from . import deloxide, valgrind
from .cases import Case
from .compiler import Tool, build
from .execution import Result
from .scoring import Outcome

ASAN_REPORTS = {
    "Use after free": "heap-use-after-free",
    "Double free": "attempting double-free",
    "Invalid free": "attempting free on address which was not malloc",
}
# These matches count towards corpus coverage without expanding the paired race comparison
TSAN_REPORTS = {
    "Data race": r"data race",
    "Use after free": r"heap-use-after-free",
    "Invalid mutex operation": r"(?:unlock of an unlocked mutex|use of an invalid mutex|"
    r"destroy of a locked mutex|double lock of a mutex)",
}
# Keep local symbolization without waiting on remote debug servers during a timed run
OPTIONS = {
    Tool.ASAN: {
        "DEBUGINFOD_URLS": "",
        "ASAN_OPTIONS": "allocator_may_return_null=1:detect_leaks=0:halt_on_error=1:exitcode=77",
    },
    Tool.TSAN: {
        "DEBUGINFOD_URLS": "",
        "TSAN_OPTIONS": "allocator_may_return_null=1:halt_on_error=1:exitcode=66",
    },
    Tool.DELOXIDE: {},
}


def select(tool: Tool, cases: list[Case]) -> list[Case]:
    if tool in (Tool.ASAN, Tool.MEMCHECK):
        return [case for case in cases if case.family in ASAN_REPORTS]
    if tool == Tool.HELGRIND:
        return [case for case in cases if case.family in ("Data race", "Invalid mutex operation")]
    if tool == Tool.TSAN:
        return [case for case in cases if case.family == "Data race"]
    return [
        case
        for case in cases
        if case.family == "Mutex deadlock" and deloxide.supported(case.path.read_text())
    ]


def classify(tool: Tool, case: Case, code: int, log: str) -> Outcome:
    # Only a matching diagnostic and tool exit status can identify the labeled family
    reports: list[str] = []
    if tool == Tool.ASAN:
        reports = re.findall(r"^==\d+==ERROR: AddressSanitizer: (.+)", log, re.M)
        expected = ASAN_REPORTS.get(case.family)
        hit = code == 77 and expected is not None and any(line.startswith(expected) for line in reports)
        if case.control and reports and code == 77 and expected:
            return Outcome.FALSE_POSITIVE
    elif tool == Tool.TSAN:
        reports = re.findall(r"^WARNING: ThreadSanitizer: (.+)", log, re.M)
        pattern = TSAN_REPORTS.get(case.family)
        hit = (
            code == 66
            and pattern is not None
            and any(re.match(rf"{pattern}\b", line) for line in reports)
        )
    else:
        hit = code == 86 and "DELOXIDE_CYCLE" in log.splitlines()
    if hit:
        return Outcome.FALSE_POSITIVE if case.control else Outcome.DETECTED
    if tool != Tool.DELOXIDE and not select(tool, [case]):
        # A different report or a timeout cannot establish the expected defect
        if reports:
            return Outcome.OTHER_REPORT
        return Outcome.STOPPED if code or "Sanitizer:" in log else Outcome.NO_REPORT
    if code or "Sanitizer:" in log or "DELOXIDE_CYCLE" in log:
        return Outcome.INCONCLUSIVE
    return Outcome.CLEAN if case.control else Outcome.MISSED


def run_baseline(tool: Tool, case: Case, deadline: int, profile: Path) -> Result:
    if tool == Tool.DELOXIDE and not select(tool, [case]):
        return Result(case, Outcome.UNSUPPORTED, None, "no equivalent blocking-lock adaptation")
    with tempfile.TemporaryDirectory(prefix="wl-baseline-") as directory:
        try:
            program = build(tool, case, profile, Path(directory))
        except subprocess.TimeoutExpired:
            return Result(case, Outcome.ERROR, None, "build timeout")
        except ValueError as error:
            return Result(case, Outcome.ERROR, None, str(error))
        except subprocess.CalledProcessError as error:
            return Result(case, Outcome.ERROR, None, error.stderr.strip()[:400])
        if tool in (Tool.MEMCHECK, Tool.HELGRIND):
            return valgrind.run(tool, case, program, deadline, bool(select(tool, [case])))
        try:
            result = subprocess.run(
                [program],
                cwd=directory,
                env={**os.environ, **OPTIONS[tool]},
                text=True,
                errors="replace",
                capture_output=True,
                timeout=deadline,
                check=False,
            )
        except subprocess.TimeoutExpired:
            verdict = Outcome.INCONCLUSIVE if select(tool, [case]) else Outcome.STOPPED
            return Result(case, verdict, None, "target timeout")
        verdict = classify(tool, case, result.returncode, result.stderr)
        detail = next(
            (
                line
                for line in result.stderr.splitlines()
                if "Sanitizer:" in line or "DELOXIDE_CYCLE" in line
            ),
            f"exit {result.returncode}",
        )
        return Result(case, verdict, None, detail)
