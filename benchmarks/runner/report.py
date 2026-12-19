"""Count outcomes by tool, check family and ground truth."""

from collections import Counter

from .cases import FAMILIES
from .execution import Result
from .experiments import ASSESSED, paired_alarms
from .scoring import Outcome


def summary(results: list[Result], name: str = "WitnessLane") -> str:
    lines = [
        "\nTool / family             Defects  Hit Miss  No verdict Err"
        "    Controls Clean No alarm  FP  No verdict Err"
    ]
    primary = [(r.case, r.primary) for r in results]
    groups = [
        (family, [(case, score) for case, score in primary if case.family == family])
        for family in FAMILIES.values()
    ]
    groups.append((f"{name} total", primary))
    groups.append(("TSan companion", [(r.case, r.tsan) for r in results if r.tsan is not None]))
    for label, group in groups:
        if not group:
            continue
        # Keep the original denominators visible even when every review is withheld
        defects = Counter(score for case, score in group if not case.control)
        controls = Counter(score for case, score in group if case.control)
        lines.append(
            f"{label:<25} {defects.total():>7} {defects[Outcome.DETECTED]:>4}"
            f" {defects[Outcome.MISSED]:>4}"
            f" {defects[Outcome.INCONCLUSIVE]:>11} {defects[Outcome.ERROR]:>3}    {controls.total():>8}"
            f" {controls[Outcome.CLEAN]:>5} {controls[Outcome.NO_ALARM]:>8}"
            f" {controls[Outcome.FALSE_POSITIVE]:>3}"
            f" {controls[Outcome.INCONCLUSIVE]:>11} {controls[Outcome.ERROR]:>3}"
        )
    # Count verified target exits separately from the checks eligible for the alarm rate
    native_controls = [r for r in results if r.case.control] if name == "WitnessLane" else []
    if native_controls:
        total = len(native_controls)
        completed = sum(r.ffi and r.exited_zero for r in native_controls)
        assessed = sum(r.primary in ASSESSED for r in native_controls)
        alarms = sum(r.primary == Outcome.FALSE_POSITIVE for r in native_controls)
        unit = "alarm" if alarms == 1 else "alarms"
        lines.append(
            f"WitnessLane controls  {completed}/{total} exited successfully, "
            f"{assessed}/{total} assessed, {alarms} {unit}"
        )
    if any(r.primary == Outcome.NO_ALARM for r in results):
        lines.append("NO_ALARM means a control finished with no finding and partial detector coverage.")
    if any(Outcome.INCONCLUSIVE in (r.primary, r.tsan) for r in results):
        lines.append("INCONCLUSIVE means no verdict. These cases never count as clean or missed.")
    return "\n".join(lines)


def comparison(native: list[Result], baseline: list[Result], name: str) -> str:
    """Compare only the cases scheduled for this independent tool."""
    by_case = {result.case: result for result in native}
    matched = [by_case[result.case] for result in baseline]
    controls = sum(result.case.control for result in matched)
    defects = len(matched) - controls
    unit = "case" if len(matched) == 1 else "cases"
    lines = [f"\nWitnessLane vs {name} on {len(matched)} shared {unit}"]
    for label, results in (("WitnessLane", matched), (name, baseline)):
        counts = Counter(result.primary for result in results)
        fields = []
        if defects:
            hits = counts[Outcome.DETECTED]
            unknown = defects - hits - counts[Outcome.MISSED]
            unit = "run" if unknown == 1 else "runs"
            fields.append(f"{hits}/{defects} detected, {unknown} unresolved defect {unit}")
        if controls:
            alarms = counts[Outcome.FALSE_POSITIVE]
            quiet = counts[Outcome.NO_ALARM] + counts[Outcome.CLEAN]
            unknown = controls - alarms - quiet
            alarm = "alarm" if alarms == 1 else "alarms"
            unit = "control" if unknown == 1 else "controls"
            fields.append(f"{alarms} {alarm}, {quiet} without alarms, {unknown} unresolved {unit}")
        lines.append(f"  {label} " + " | ".join(fields))
    # The two totals above include runs where only one tool reached a verdict
    if controls:
        lines.append(paired_alarms(matched, baseline, name))
    return "\n".join(lines)
