# Checks per-tool totals for defects and controls
# The table must expose missing assessments so readers can judge coverage

from pathlib import Path

from runner.cases import Case
from runner.execution import Result
from runner.report import comparison, summary
from runner.scoring import Outcome


def test_denominators() -> None:
    race = Case(Path("race.c"), "Data race", False)
    safe = Case(Path("ordered_control.rs"), "Data race", True)
    heap = Case(Path("heap.rs"), "Invalid free", False)
    results = [
        Result(race, Outcome.DETECTED, Outcome.INCONCLUSIVE),
        Result(safe, Outcome.INCONCLUSIVE, Outcome.FALSE_POSITIVE),
        Result(heap, Outcome.ERROR, None),
    ]
    lines = [" ".join(line.split()) for line in summary(results).splitlines()]
    assert "Data race 1 1 0 0 0 1 0 0 0 1 0" in lines
    assert "WitnessLane total 2 1 0 0 1 1 0 0 0 1 0" in lines
    assert "TSan companion 1 0 0 1 0 1 0 0 1 0 0" in lines


def test_control_completion() -> None:
    # A finished program can leave the target check without a qualifying event
    def control(name: str, score: Outcome, exited: bool) -> Result:
        case = Case(Path(name), "Use after free", True)
        return Result(case, score, None, ffi=True, exited_zero=exited)

    results = [
        control("borrow.c", Outcome.NO_ALARM, True),
        control("opaque.rs", Outcome.INCONCLUSIVE, True),
        control("timeout.rs", Outcome.INCONCLUSIVE, False),
        control("flagged.c", Outcome.FALSE_POSITIVE, True),
        Result(Case(Path("failed.rs"), "Use after free", True), Outcome.ERROR, None),
        Result(Case(Path("faulty.c"), "Use after free", False), Outcome.DETECTED, None),
    ]
    line = "WitnessLane controls  3/5 exited successfully, 2/5 assessed, 1 alarm"
    assert line in summary(results)
    assert "WitnessLane controls" not in summary(results, "memcheck")
    assert "WitnessLane controls" not in summary(results[-1:])


def test_matched_summary() -> None:
    # Pair by identity even when the tools finish in a different order
    hit = Case(Path("race.c"), "Data race", False)
    miss = Case(Path("other.rs"), "Data race", False)
    safe = Case(Path("safe.c"), "Data race", True)
    extra = Case(Path("other.c"), "Invalid free", False)
    wl = [
        Result(extra, Outcome.DETECTED, None),
        Result(miss, Outcome.INCONCLUSIVE, None),
        Result(hit, Outcome.DETECTED, None),
        Result(safe, Outcome.NO_ALARM, None),
    ]
    baseline = [
        Result(hit, Outcome.DETECTED, None),
        Result(safe, Outcome.FALSE_POSITIVE, None),
        Result(miss, Outcome.DETECTED, None),
    ]
    output = comparison(wl, baseline, "tsan")
    assert "WitnessLane vs tsan on 3 shared cases" in output
    assert "WitnessLane 1/2 detected, 1 unresolved defect run | 0 alarms, 1 without alarms" in output
    assert "tsan 2/2 detected, 0 unresolved defect runs | 1 alarm, 0 without alarms" in output


def test_unresolved_controls() -> None:
    # Zero alarms must not imply that every control received a result
    safe = Case(Path("safe.c"), "Data race", True)
    native = [Result(safe, Outcome.INCONCLUSIVE, None)]
    baseline = [Result(safe, Outcome.CLEAN, None)]
    output = comparison(native, baseline, "tsan")
    assert "WitnessLane 0 alarms, 0 without alarms, 1 unresolved control" in output
    assert "tsan 0 alarms, 1 without alarms, 0 unresolved control" in output
    assert "Shared controls / tsan  0 paired, 1 excluded" in output
    assert "WitnessLane N/A" in output


def test_common_denominator() -> None:
    # A warning cannot enter a paired rate when the other tool withheld its result
    shared = Case(Path("guarded.c"), "Data race", True)
    unknown = Case(Path("waiting.rs"), "Data race", True)
    native = [Result(shared, Outcome.NO_ALARM, None), Result(unknown, Outcome.ERROR, None)]
    baseline = [Result(unknown, Outcome.FALSE_POSITIVE, None), Result(shared, Outcome.CLEAN, None)]
    output = comparison(native, baseline, "helgrind")
    assert "helgrind 1 alarm, 1 without alarms" in output
    assert "Shared controls / helgrind  1 paired, 1 excluded" in output
    assert "WitnessLane 0/1" in output
    assert "helgrind 0/1" in output
