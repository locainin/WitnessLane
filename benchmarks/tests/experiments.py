# Check the four research questions against scheduled cases
# Missing support and inconclusive outcomes must remain visible in every denominator

from pathlib import Path

import pytest

from runner.baselines import classify
from runner.cases import Case
from runner.compiler import Tool
from runner.execution import Result
from runner.experiments import breadth, entry_points, false_positives, paired_alarms
from runner.scoring import Outcome


def row(file: str, outcome: Outcome) -> Result:
    return Result(Case(Path(file), "Data race", "_control" in file), outcome, None)


def test_entry_points() -> None:
    # Comparing totals alone hides opposite errors on different inputs
    results = [
        row("one.c", Outcome.DETECTED),
        row("one.rs", Outcome.MISSED),
        row("two.c", Outcome.MISSED),
        row("two.rs", Outcome.DETECTED),
        row("three_control.c", Outcome.NO_ALARM),
    ]
    text = entry_points(results)
    assert "0/2 agree" in text and "1 unpaired" in text
    assert "one" in text and "two" in text


def test_control_alarms() -> None:
    # Equal outcomes can include two false alarms or two withheld results
    rows = [
        row("roundtrip_a_control.c", Outcome.FALSE_POSITIVE),
        row("roundtrip_a_control.rs", Outcome.FALSE_POSITIVE),
        row("roundtrip_b_control.c", Outcome.NO_ALARM),
        row("roundtrip_b_control.rs", Outcome.INCONCLUSIVE),
        row("earlier_control.c", Outcome.CLEAN),
    ]
    text = entry_points(rows)
    assert "1/2 agree" in text
    assert ".c controls  1 alarm, 2 quiet, 0 unresolved" in text
    assert ".rs controls  1 alarm, 0 quiet, 1 unresolved" in text
    assert "Round trips  4 controls, 2 alarms, 1 quiet, 1 unresolved" in text


def test_scope() -> None:
    # A sanitizer can stop during an unrelated workload without finding its labeled defect
    race = row("one.c", Outcome.DETECTED)
    assert classify(Tool.ASAN, race.case, 0, "") == Outcome.NO_REPORT
    assert (
        classify(Tool.ASAN, race.case, 77, "==4==ERROR: AddressSanitizer: SEGV") == Outcome.OTHER_REPORT
    )
    assert classify(Tool.ASAN, race.case, -11, "") == Outcome.STOPPED
    assert classify(Tool.TSAN, race.case, 0, "") == Outcome.MISSED
    text = breadth([row("one.c", Outcome.NO_REPORT), row("two.c", Outcome.UNSUPPORTED)])
    assert "0/2 labeled defects" in text and "1 unsupported" in text


@pytest.mark.parametrize(
    ("family", "diagnostic"),
    [
        ("Use after free", "heap-use-after-free"),
        ("Invalid mutex operation", "unlock of an unlocked mutex (or by a wrong thread)"),
        ("Invalid mutex operation", "use of an invalid mutex (e.g. uninitialized or destroyed)"),
    ],
)
def test_extra_reports(family: str, diagnostic: str) -> None:
    # A specialist can identify another family without changing the shared trial set
    case = Case(Path("example.rs"), family, False)
    line = f"WARNING: ThreadSanitizer: {diagnostic} (pid=7)"
    assert classify(Tool.TSAN, case, 66, line) == Outcome.DETECTED
    assert classify(Tool.TSAN, case, 1, line) == Outcome.OTHER_REPORT
    control = Case(Path("example_control.rs"), family, True)
    assert classify(Tool.TSAN, control, 66, line) == Outcome.FALSE_POSITIVE
    wait = Case(Path("cycle.c"), "Mutex deadlock", False)
    assert classify(Tool.TSAN, wait, 66, line) == Outcome.OTHER_REPORT


def test_potential_cycle() -> None:
    # A lock order warning alone cannot establish an actual wait cycle
    case = Case(Path("cycle.c"), "Mutex deadlock", False)
    line = "WARNING: ThreadSanitizer: lock-order-inversion (potential deadlock)"
    assert classify(Tool.TSAN, case, 66, line) == Outcome.OTHER_REPORT


def test_corpus_controls() -> None:
    # A silent control is an observation even outside the head-to-head subset
    results = [
        row("one.c", Outcome.DETECTED),
        row("two.rs", Outcome.NO_REPORT),
        row("three_control.c", Outcome.NO_REPORT),
        row("four_control.rs", Outcome.STOPPED),
    ]
    text = breadth(results)
    assert "1/2 controls without alarms" in text
    assert "Data race 1/2" in text
    assert "1 stopped" in text


def test_false_positives() -> None:
    # Defects and withheld runs cannot dilute an alarm rate

    rows = [
        row("fault.rs", Outcome.DETECTED),
        row("one_control.rs", Outcome.CLEAN),
        row("two_control.c", Outcome.NO_ALARM),
        row("three_control.rs", Outcome.FALSE_POSITIVE),
        row("four_control.rs", Outcome.INCONCLUSIVE),
        row("five_control.c", Outcome.ERROR),
    ]
    assert false_positives(rows) == "1/3 (33.33%)  5 scheduled, 2 unresolved"
    assert false_positives(rows[-2:]) == "N/A  2 scheduled, 2 unresolved"
    assert false_positives(rows[:2]).startswith("0/1 (0.00%)")
    assert false_positives(rows[:1]).startswith("N/A")


def test_false_negatives() -> None:
    from runner.experiments import false_negatives

    # A withheld verdict reduces detection, but it cannot establish a negative verdict
    rows = [
        row("hit.c", Outcome.DETECTED),
        row("miss.rs", Outcome.MISSED),
        row("open.c", Outcome.INCONCLUSIVE),
        row("failed.rs", Outcome.ERROR),
        row("safe_control.c", Outcome.CLEAN),
    ]
    assert false_negatives(rows) == "1/2 (50.00%)  4 scheduled, 2 unresolved"
    assert false_negatives(rows[2:]) == "N/A  2 scheduled, 2 unresolved"
    assert false_negatives(rows[:1]) == "0/1 (0.00%)  1 scheduled, 0 unresolved"


def test_shared_controls() -> None:
    # Pair only controls that both tools assessed so missing results cannot favor either tool

    native = [row("a_control.rs", Outcome.NO_ALARM), row("b_control.c", Outcome.ERROR)]
    other = [row("a_control.rs", Outcome.FALSE_POSITIVE), row("b_control.c", Outcome.CLEAN)]
    text = paired_alarms(native, other, "tsan")
    assert "WitnessLane 0/1 (0.00%)" in text and "tsan 1/1 (100.00%)" in text
    assert "1 excluded" in text
