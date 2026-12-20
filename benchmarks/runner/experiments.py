"""Measure coverage, entry-point agreement and errors on shared cases."""

from collections import Counter
from pathlib import Path

from .cases import FAMILIES
from .execution import Result
from .scoring import Outcome

UNRESOLVED = {Outcome.ERROR, Outcome.INCONCLUSIVE}


def breadth(rows: list[Result]) -> str:
    """Use the whole corpus as denominator, preserving out-of-scope observations."""
    counts = Counter(row.primary for row in rows)
    defects = sum(not row.case.control for row in rows)
    controls = len(rows) - defects
    quiet = sum(
        row.case.control and row.primary in (Outcome.CLEAN, Outcome.NO_ALARM, Outcome.NO_REPORT)
        for row in rows
    )
    # Include every scheduled defect in the family breakdown, even unsupported inputs
    labeled = Counter(row.case.family for row in rows if not row.case.control)
    hits = Counter(row.case.family for row in rows if row.primary == Outcome.DETECTED)
    breakdown = ", ".join(
        f"{family} {hits[family]}/{labeled[family]}" for family in FAMILIES.values() if labeled[family]
    )
    unknown = sum(counts[score] for score in UNRESOLVED)
    return (
        f"{counts[Outcome.DETECTED]}/{defects} labeled defects detected, "
        f"{quiet}/{controls} controls without alarms, "
        f"{counts[Outcome.FALSE_POSITIVE]} false positives, "
        f"{unknown} unresolved, {counts[Outcome.UNSUPPORTED]} unsupported\n"
        f"  Outside the paired scope, {counts[Outcome.OTHER_REPORT]} other reports, "
        f"{counts[Outcome.NO_REPORT]} without reports, {counts[Outcome.STOPPED]} stopped"
        + (f"\n  Detections by family  {breakdown}" if breakdown else "")
    )


def entry_points(rows: list[Result]) -> str:
    """Compare the two entry variants within each scenario before pooling totals."""
    pairs: dict[Path, dict[str, Outcome]] = {}
    for result in rows:
        path = result.case.path
        pairs.setdefault(path.with_suffix(""), {})[path.suffix] = result.primary
    agree = unpaired = 0
    differences = []
    for path, pair in pairs.items():
        if ".c" not in pair or ".rs" not in pair:
            unpaired += 1
        elif pair[".c"] == pair[".rs"] and pair[".c"] not in UNRESOLVED:
            agree += 1
        else:
            differences.append(f"  {path.stem}  C {pair['.c']}  Rust {pair['.rs']}")
    scores = []
    for ext in (".c", ".rs"):
        group = [r for r in rows if r.case.path.suffix == ext]
        hits = sum(r.primary == Outcome.DETECTED for r in group)
        defects = sum(not r.case.control for r in group)
        if defects:
            scores.append(f"{ext} {hits}/{defects} detected")
        controls = [r for r in group if r.case.control]
        if controls:
            scores.append(f"{ext} controls  {control_counts(controls)}")

    # Keep the callback subset in the overall counts and make its alarms easy to inspect
    callbacks = [r for r in rows if r.case.control and r.case.path.stem.startswith("roundtrip_")]
    if callbacks:
        scores.append(f"Round trips  {len(callbacks)} controls, {control_counts(callbacks)}")
    return "\n".join(
        [f"{agree}/{len(pairs) - unpaired} agree, {unpaired} unpaired", *scores, *differences]
    )


def control_counts(rows: list[Result]) -> str:
    alarms = sum(row.primary == Outcome.FALSE_POSITIVE for row in rows)
    quiet = sum(row.primary in (Outcome.CLEAN, Outcome.NO_ALARM) for row in rows)
    noun = "alarm" if alarms == 1 else "alarms"
    return f"{alarms} {noun}, {quiet} quiet, {len(rows) - alarms - quiet} unresolved"


# This is an execution-level alarm rate. Partial coverage does not prove a program safe
ASSESSED = {Outcome.FALSE_POSITIVE, Outcome.CLEAN, Outcome.NO_ALARM}


def _error_rate(outcomes: list[Outcome], eligible: set[Outcome], error: Outcome) -> str:
    count = outcomes.count(error)
    assessed = sum(outcome in eligible for outcome in outcomes)
    rate = f"{count}/{assessed} ({count / assessed:.2%})" if assessed else "N/A"
    return f"{rate}  {len(outcomes)} scheduled, {len(outcomes) - assessed} unresolved"


def false_positives(rows: list[Result]) -> str:
    return _error_rate([r.primary for r in rows if r.case.control], ASSESSED, Outcome.FALSE_POSITIVE)


def false_negatives(rows: list[Result]) -> str:
    # Timeouts, withheld results and tool errors have no negative verdict
    defects = [r.primary for r in rows if not r.case.control]
    return _error_rate(defects, {Outcome.DETECTED, Outcome.MISSED}, Outcome.MISSED)


def paired_alarms(native: list[Result], baseline: list[Result], name: str) -> str:
    """Use the same assessed controls on both sides and disclose missing pairs."""
    lookup = {row.case: row for row in native if row.case.control}
    controls = [row for row in baseline if row.case.control]
    common = [
        row
        for row in controls
        if row.primary in ASSESSED and row.case in lookup and lookup[row.case].primary in ASSESSED
    ]
    matched = [lookup[row.case] for row in common]
    return (
        f"Shared controls / {name}  {len(common)} paired, {len(controls) - len(common)} excluded\n"
        f"  WitnessLane {false_positives(matched)}\n"
        f"  {name} {false_positives(common)}"
    )
