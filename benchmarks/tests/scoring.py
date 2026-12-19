# Checks which native and TSan observations count as evidence
# A positive needs the expected family and a negative needs an assessed run
# Incomplete runs must never improve a tool's score

from pathlib import Path

import pytest

from runner.cases import FAMILIES, Case
from runner.scoring import Outcome, score_native, score_tsan

RACE = Case(Path("race.c"), "Data race", False)
CONTROL = Case(Path("ordered_control.rs"), "Data race", True)
READY = "Recording ready: target exited with status 0"
CLEAN = "no-counterexample, 1 access pair evaluated, 0 finding(s)"
FOUND = "finding, 2 access pairs evaluated, 1 finding(s)"
SKIP = "not-run, 0 evaluated, 0 finding(s)"
COMPANION = "TSan companion: target exited with status 0\n"


def review(race: str = CLEAN, heap: str = SKIP) -> str:
    rows = dict.fromkeys(FAMILIES.values(), SKIP)
    rows.update({"Data race": race, "Invalid free": heap})
    count = sum(value.startswith("finding,") for value in rows.values())
    return (
        "\n".join(
            [
                READY,
                f"Automatic review: {count} WitnessLane finding(s).",
                "TSan not run in this recording",
                *(f"  {key}: {value}" for key, value in rows.items()),
                "Coverage is partial. See the evaluated counts and exclusions for each check.",
                "Recorded checks: no recorded result.",
            ]
        )
        + "\n"
    )


@pytest.mark.parametrize(
    "output",
    [
        "",
        "Automatic review unavailable: error",
        "Automatic review: findings withheld; raw diagnostics only.",
        review(SKIP),
        review("unsupported, 0 evaluated, 0 finding(s)"),
        review("incomplete, 2 ordered overlapping address pairs evaluated, 0 finding(s)"),
        review("incomplete, results withheld"),
        review("no-counterexample, 0 evaluated, 0 finding(s)"),
        review().replace(READY, "Recording ready: target timeout"),
        review().replace("status 0", "status 1"),
        review().replace("0 WitnessLane", "1 WitnessLane"),
        review().replace("  Double free:", "  Data race:"),
        review().split("  Mutex deadlock:")[0],
        review() + "Automatic review: capture evidence is incomplete.",
    ],
)
def test_incomplete_review(output: str) -> None:
    for case in CONTROL, RACE:
        assert score_native(case, output) == Outcome.INCONCLUSIVE


def test_matching_family() -> None:
    assert score_native(RACE, review(FOUND)) == Outcome.DETECTED
    assert score_native(CONTROL, review()) == Outcome.CLEAN
    other = review(heap="finding, 1 evaluated, 1 finding(s)")
    assert score_native(CONTROL, other) == Outcome.FALSE_POSITIVE
    assert score_native(RACE, other) == Outcome.MISSED


def test_target_exit() -> None:
    from runner.scoring import exited_zero

    assert exited_zero(review(SKIP)) is True
    assert exited_zero(review().replace("status 0", "status 7")) is False
    assert exited_zero(review().replace(READY, "Recording ready: target timeout")) is False
    # Companion success and duplicated target records cannot establish a native exit
    assert exited_zero(COMPANION) is None
    assert exited_zero(review() + READY) is None
    assert exited_zero(review() + "Native recording:\n" + READY) is True
    assert score_native(CONTROL, review() + READY) == Outcome.INCONCLUSIVE


def test_confirmed_cycle() -> None:
    case = Case(Path("cycle.c"), "Mutex deadlock", False)
    output = review().replace(READY, "Recording ready: target timeout")
    assert score_native(case, output) == Outcome.INCONCLUSIVE
    output = output.replace(
        f"Mutex deadlock: {SKIP}", "Mutex deadlock: finding, 1 mutex wait cycle evaluated, 1 finding(s)"
    )
    assert score_native(case, output.replace("0 WitnessLane", "1 WitnessLane")) == Outcome.DETECTED


def test_separate_verdicts() -> None:
    output = review() + COMPANION.replace("status 0", "status 66") + "TSan: 1 retained race report(s)."
    assert score_native(RACE, output) == Outcome.MISSED
    assert score_tsan(RACE, output) == Outcome.DETECTED
    assert score_tsan(CONTROL, output) == Outcome.FALSE_POSITIVE
    output = review(FOUND) + COMPANION + "TSan: 0 retained race report(s)."
    assert score_native(RACE, output) == Outcome.DETECTED
    assert score_tsan(RACE, output) == Outcome.MISSED
    assert score_tsan(CONTROL, output) == Outcome.CLEAN


@pytest.mark.parametrize(
    "companion",
    [
        "Requested TSan companion skipped: unavailable.",
        "TSan: 1 retained race report(s).",
        COMPANION + "TSan channel: report captured.",
        COMPANION + "TSan: 1 process-unproved diagnostic(s).",
        COMPANION + "TSan: 0 retained race report(s).\n"
        "TSan evidence is runtime-failure; see the retained diagnostic output.",
        COMPANION + "TSan: 1 retained race report(s).\n"
        "TSan evidence is incomplete; see the retained diagnostic output.",
        "TSan companion: target timeout\nTSan: 0 retained race report(s).",
    ],
)
def test_unqualified_tsan(companion: str) -> None:
    assert score_tsan(CONTROL, review() + companion) == Outcome.INCONCLUSIVE
    assert score_tsan(RACE, review() + companion) == Outcome.INCONCLUSIVE


@pytest.mark.parametrize(
    "warning",
    [
        "TSan output was truncated.",
        "TSan run timed out.",
        "TSan process coverage is unproved; retained reports are diagnostics.",
        "TSan channel: unavailable.",
        "TSan channel: runtime failure.",
        "TSan channel: incomplete.",
    ],
)
def test_tsan_warnings(warning: str) -> None:
    output = f"{warning}\n{COMPANION}TSan: 0 retained race report(s)."
    assert score_tsan(CONTROL, output) == Outcome.INCONCLUSIVE


def test_retained_finding() -> None:
    output = review(FOUND).replace(SKIP, "incomplete, results withheld")
    output = output.replace("finding(s).", "finding(s) (1 additional process-unproved diagnostic(s)).")
    output += "Automatic review: capture evidence is incomplete."
    assert score_native(RACE, output) == Outcome.DETECTED


def test_observed_control() -> None:
    # A completed run can measure alarms without proving a negative
    row = "incomplete, 2 ordered overlapping address pairs evaluated, 0 finding(s)"
    output = review(row).replace(row, row + "\n    Both C and Rust executed. Coverage is partial.")
    assert score_native(CONTROL, output) == Outcome.NO_ALARM
    assert score_native(RACE, output) == Outcome.INCONCLUSIVE
    for partial in (
        output.replace("2 ordered", "0 ordered"),
        output.replace("status 0", "status 1"),
        output.replace("finding(s).", "finding(s) (1 additional process-unproved diagnostic(s))."),
        output + "Automatic review: capture evidence is incomplete.",
        output.replace(SKIP, "incomplete, results withheld"),
    ):
        assert score_native(CONTROL, partial) == Outcome.INCONCLUSIVE


def test_unsampled_cycle() -> None:
    # Finishing every request does not establish that the detector checked a cycle
    case = Case(Path("ordered_control.c"), "Mutex deadlock", True)
    row = f"Mutex deadlock: {SKIP}"
    output = review().replace(row, row + "\n    Both C and Rust executed. Completed lock requests: 4.")
    assert score_native(case, output) == Outcome.INCONCLUSIVE
    assert score_native(case, output.replace("4.", "0.")) == Outcome.INCONCLUSIVE
    assert score_native(case, output.replace("not-run", "unsupported")) == Outcome.INCONCLUSIVE


def test_disjoint_scan() -> None:
    # A complete scan can rule out overlap before any pair needs a clock comparison
    row = "incomplete, 0 access pairs evaluated, 0 finding(s)"
    proof = "Both C and Rust executed. No conflicting address overlap across threads in 7 accesses."
    output = review(row).replace(row, f"{row}\n    {proof}")
    assert score_native(CONTROL, output) == Outcome.NO_ALARM
    assert score_native(RACE, output) == Outcome.INCONCLUSIVE
    for damaged in (
        output.replace("7 accesses", "1 accesses"),
        output.replace(proof, ""),
        output + "Automatic review: capture evidence is incomplete.",
    ):
        assert score_native(CONTROL, damaged) == Outcome.INCONCLUSIVE
