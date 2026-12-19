# Checks profile selection and the terminal interface
# Every race needs a native run and CLI failures must stay visible

import subprocess
import sys
from pathlib import Path

from runner.cases import discover
from runner.execution import command, explain

MAIN = Path(__file__).resolve().parents[1] / "main.py"


def test_profiles() -> None:
    cases = discover()
    race = [case for case in cases if case.family == "Data race"]
    assert len(race) == 130
    assert sum(case.control for case in race) == 70
    for case in cases:
        native = command(case, "wl", 4, False)
        assert native == [
            "wl",
            str(case.path),
            "--no-open",
            "--verbose",
            "--deadline",
            "4",
            "--no-tsan",
        ]
        flag = "--tsan-companion" if case in race else "--no-tsan"
        assert command(case, "wl", 4, True) == [*native[:-1], flag]


def invoke(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-B", str(MAIN), *args], text=True, capture_output=True, check=False
    )


def test_listing() -> None:
    output = invoke("--list", "--filter", "Data race", "--cli", "does-not-exist")
    assert output.returncode == 0
    assert "130 cases" in output.stdout
    assert "ordered_race_control.rs" in output.stdout
    assert invoke("--list", "--filter", "missing-case").returncode == 2
    assert invoke("--deadline", "0").returncode == 2


def test_separate_suites() -> None:
    # Keep both later samples outside the original paired comparison
    examples = invoke("--list", "--suite", "examples")
    assert examples.returncode == 0
    for group in (
        "wl 406 cases",
        "asan 150 cases",
        "tsan 138 cases",
        "memcheck 150 cases",
        "helgrind 177 cases",
    ):
        assert group in examples.stdout
    assert "data-race/read_write_ffi.c" not in examples.stdout
    assert "data-race/memcpy_overlap.c" in examples.stdout
    # The new examples have both entry points. The runner counts unpaired examples separately
    assert invoke("--suite", "examples", "--benchmark", "entry", "--list").returncode == 0
    holdout = invoke("--list", "--suite", "holdout")
    assert holdout.returncode == 0
    for group in (
        "wl 406 cases",
        "asan 144 cases",
        "tsan 132 cases",
        "memcheck 144 cases",
        "helgrind 182 cases",
    ):
        assert group in holdout.stdout


def test_false_negative_plan() -> None:
    result = invoke("--list", "--benchmark", "false-negatives")
    assert result.returncode == 0
    assert "  control  " not in result.stdout
    for group in ("wl 170 cases", "asan 50 cases", "tsan 60 cases", "deloxide 50 cases"):
        assert group in result.stdout


def cli_fixture(directory: Path, body: str) -> str:
    cli = directory / "wl"
    cli.write_text(f"#!/usr/bin/env python3\nimport sys\n{body}\n")
    cli.chmod(0o700)
    return str(cli)


def test_cli_failure(tmp_path: Path) -> None:
    cli = cli_fixture(tmp_path, "sys.exit('compile failed')")
    output = invoke("--tool", "wl", "--cli", cli, "--filter", "null_release_control.c")
    assert output.returncode == 1
    assert "compile failed" in output.stdout
    assert "ERROR" in output.stdout


def test_unverified_exit(tmp_path: Path) -> None:
    cli = cli_fixture(
        tmp_path, "print('Recording ready: target exited with status 0', file=sys.stderr)"
    )
    output = invoke("--tool", "wl", "--cli", cli, "--filter", "null_release_control.c")
    assert output.returncode == 1
    assert "WitnessLane controls  0/1 exited successfully, 0/1 assessed, 0 alarms" in output.stdout


def test_ignore_stdout(tmp_path: Path) -> None:
    cli = cli_fixture(
        tmp_path,
        "print('TSan companion: target exited with status 0')\n"
        "print('TSan: 1 retained race report(s).')",
    )
    output = invoke("--tool", "wl", "--cli", cli, "--tsan", "--filter", "cross_language_race.c")
    assert output.returncode == 1
    assert "native INCONCLUSIVE  TSan INCONCLUSIVE" in output.stdout


def test_raw_count(tmp_path: Path) -> None:
    cli = cli_fixture(
        tmp_path,
        "print('TSan process coverage is unproved; retained reports are diagnostics.',"
        " file=sys.stderr)\n"
        "print('TSan: 2 process-unproved diagnostic(s).', file=sys.stderr)",
    )
    output = invoke("--tool", "wl", "--cli", cli, "--tsan", "--filter", "read_write_race.rs")
    assert output.returncode == 1
    assert "TSan INCONCLUSIVE" in output.stdout
    assert "2 process-unproved diagnostic(s)" in output.stdout


def test_coverage_reason(tmp_path: Path) -> None:
    cli = cli_fixture(
        tmp_path,
        "assert '--verbose' in sys.argv\n"
        "print('Mixed compiler proof incomplete: missing nounwind', file=sys.stderr)\n"
        "print('  Data race: incomplete, results withheld', file=sys.stderr)",
    )
    result = invoke("--tool", "wl", "--cli", cli, "--filter", "read_write_race.rs")
    assert result.returncode == 1
    assert "INCONCLUSIVE" in result.stdout and "missing nounwind" in result.stdout


def test_missing_loader_record() -> None:
    case = next(case for case in discover() if case.path.name == "end_cursor.c")
    launch = "Launch observation unavailable: the program exited without a final loader record"
    lines = [
        "Mixed compiler proof incomplete: missing nounwind",
        launch,
        "  Invalid free: incomplete, results withheld",
    ]
    assert explain(case, lines) == launch


def test_control_evidence() -> None:
    # A general compiler warning must not hide why the requested check lacked evidence
    warning = "Mixed compiler proof incomplete: missing nounwind"
    cases = {case.family: case for case in discover() if case.control}
    wait = [
        warning,
        "  Mutex deadlock: not-run, 0 evaluated, 0 finding(s)",
        "    Both C and Rust executed. Completed lock requests: 4. "
        "No qualified stopped-state mutex snapshot was retained.",
    ]
    assert explain(cases["Mutex deadlock"], wait).startswith("Completed lock requests: 4.")
    heap = [warning, "  Use after free: incomplete, 0 evaluated, 0 finding(s)"]
    assert explain(cases["Use after free"], heap).startswith("No heap access evaluated.")
    race = [
        warning,
        "  Data race: incomplete, 2 ordered overlapping address pairs evaluated, 0 finding(s)",
        "    Both C and Rust executed. Qualified synchronization paths ordered 2 overlapping "
        "address pairs; shared storage lifetimes and complete synchronization remain unqualified.",
    ]
    assert "ordered 2 overlapping address pairs" in explain(cases["Data race"], race)


def test_baseline_listing() -> None:
    listing = invoke("--list", "--tool", "deloxide")
    assert listing.returncode == 0
    assert "110 cases" in listing.stdout
    assert "handoff_history" not in listing.stdout
    assert invoke("--tool", "tsan", "--tsan").returncode == 2


def test_comparison_plan() -> None:
    listing = invoke("--list")
    assert listing.returncode == 0
    for group in ("wl 370 cases", "asan 110 cases", "tsan 130 cases", "deloxide 110 cases"):
        assert group in listing.stdout
    assert "adapted" in listing.stdout
    assert "4 excluded" in listing.stdout


def test_empty_scope() -> None:
    listing = invoke("--list", "--tool", "all", "--filter", "invalid-mutex-operation")
    assert listing.returncode == 0
    assert "wl 16 cases" in listing.stdout
    assert "asan 0 cases" in listing.stdout
    assert invoke("--list", "--tool", "asan", "--filter", "data-race").returncode == 2


def test_scoped_counts(tmp_path: Path) -> None:
    # Only the requested check's work belongs in the explanation
    cli = cli_fixture(
        tmp_path,
        "print('Mixed compiler proof incomplete: missing nounwind: _RLongSymbol', file=sys.stderr)\n"
        "print('  Double free: incomplete, results withheld', file=sys.stderr)\n"
        "print('    Recorded scope only (6 evaluated).', file=sys.stderr)\n"
        "print('  Data race: incomplete, results withheld', file=sys.stderr)\n"
        "print('    Recorded scope only (2 evaluated).', file=sys.stderr)",
    )
    result = invoke("--tool", "wl", "--cli", cli, "--filter", "ordered_race_control.rs")
    assert result.returncode == 1
    assert "INCONCLUSIVE" in result.stdout
    assert "2 evaluated" in result.stdout and "6 evaluated" not in result.stdout
    assert "missing nounwind" in result.stdout and "_RLongSymbol" not in result.stdout


def test_companion_plan() -> None:
    # A companion is a separate execution and requires its own launch evidence
    args = ("--list", "--filter", "read_write_race.rs")
    default = invoke(*args)
    assert "TSan companion" not in default.stdout
    assert "tsan 1 case" in default.stdout
    assert "TSan companion 1 cases" in invoke(*args, "--tsan").stdout


def test_matched_cases() -> None:
    # The paired mode must use the same source paths on both sides
    for tool in ("asan", "tsan", "deloxide", "helgrind", "memcheck"):
        plan = invoke("--list", "--against", tool)
        assert plan.returncode == 0
        rows = [
            line for line in plan.stdout.splitlines() if "  control  " in line or "  defect  " in line
        ]
        count = {"tsan": 130, "helgrind": 146}.get(tool, 110)
        assert len(rows) == count * 2
        assert rows[:count] == rows[count:]
    assert invoke("--against", "asan", "--tool", "wl").returncode == 2
    assert invoke("--against", "deloxide", "--filter", "handoff_history").returncode == 2


def test_zero_pairs() -> None:
    # A complete process history can still leave the race check without a candidate
    from runner.execution import explain

    race = next(case for case in discover() if case.family == "Data race")
    lines = [
        "Mixed compiler proof incomplete: missing nounwind",
        "  Data race: incomplete, 0 access pairs evaluated, 0 finding(s)",
        "    Independent race analysis has not run. Observed accesses: 17.",
    ]
    assert explain(race, lines) == f"No access pairs evaluated. {lines[2].strip()}"


def test_experiment_plan() -> None:
    # Only the corpus comparison runs sanitizers on out-of-scope workloads
    for name in ("head-to-head", "corpus", "entry", "all"):
        plan = invoke("--benchmark", name, "--list")
        assert plan.returncode == 0
        assert ("asan 370 cases" in plan.stdout) == (name in {"corpus", "all"})
        assert ("tsan 370 cases" in plan.stdout) == (name in {"corpus", "all"})
        if name in {"corpus", "all"}:
            assert "260 unsupported" in plan.stdout
    for removed in ("repeatability", "evidence"):
        assert invoke("--benchmark", removed, "--list").returncode == 2
    assert invoke("--benchmark", "entry", "--jobs", "0").returncode == 2


def test_unmodeled_order() -> None:
    # A zero count must preserve the reason synchronization could not be assessed
    from runner.execution import explain

    race = next(case for case in discover() if case.family == "Data race")
    lines = [
        "  Data race: incomplete, 0 access pairs evaluated, 0 finding(s)",
        "    Atomic fence ordering is not modeled. Observed accesses: 12.",
    ]
    assert "Atomic fence ordering is not modeled" in explain(race, lines)


def test_control_plan() -> None:
    # The false-positive experiment runs safe programs only, paired by specialty
    plan = invoke("--benchmark", "false-positives", "--list")
    assert plan.returncode == 0
    assert "  defect  " not in plan.stdout
    for line in ("wl 200 cases", "asan 60 cases", "tsan 70 cases", "deloxide 60 cases"):
        assert line in plan.stdout
    assert (
        invoke("--benchmark", "false-positives", "--filter", "split_guards.c", "--list").returncode == 2
    )
