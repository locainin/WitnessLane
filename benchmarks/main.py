"""Run mixed C/Rust benchmarks and print each tool's results separately."""

import argparse
import os
import shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from runner.baselines import run_baseline, select
from runner.cases import ROOT, Case, suite
from runner.compiler import Tool, toolchain
from runner.execution import Result, run
from runner.experiments import breadth, entry_points, false_negatives, false_positives, paired_alarms
from runner.report import comparison, summary
from runner.scoring import Outcome

PROFILE = ROOT.parents[1] / ".local-runs/wl-benchmark-profile"


def local_environment() -> None:
    # Limit the pinned toolchain to this process and its children
    for name, subdir in (("PATH", "llvm/usr/bin"), ("LD_LIBRARY_PATH", "llvm/usr/lib")):
        previous = os.environ.get(name)
        os.environ[name] = str(PROFILE / subdir) + (os.pathsep + previous if previous else "")
    os.environ["RUSTUP_HOME"] = str(PROFILE / "rustup")
    # Preserve cached loader symbols when switching to the pinned build cache
    cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    os.environ.setdefault("DEBUGINFOD_CACHE_PATH", str(cache / "debuginfod_client"))
    os.environ["XDG_CACHE_HOME"] = str(PROFILE / "cache")


def evaluate(
    tool: Tool | None, cases: list[Case], cli: str, deadline: int, companion: bool, jobs: int
) -> list[Result]:
    def execute(case: Case) -> Result:
        if tool:
            return run_baseline(tool, case, deadline, PROFILE)
        return run(case, cli, deadline, companion)

    # Keep stdout deterministic even when independent builds finish out of order
    results = []
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        for index, result in enumerate(pool.map(execute, cases), 1):
            results.append(result)
            diagnostic = f"  TSan {result.tsan}" if result.tsan else ""
            label = f"[{index}/{len(cases)}] {result.case.label}  {tool or 'native'} {result.primary}"
            print(f"{label}{diagnostic}  {result.detail}".rstrip(), flush=True)
    return results


def passed(results: list[Result]) -> bool:
    return all(
        score in (None, Outcome.CLEAN, Outcome.NO_ALARM, Outcome.DETECTED)
        for result in results
        for score in (result.primary, result.tsan)
    )


def arguments() -> tuple[argparse.ArgumentParser, argparse.Namespace]:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--against",
        type=Tool,
        choices=list(Tool),
        help="Run WitnessLane and one specialist on identical cases",
    )
    mode.add_argument(
        "--tool",
        choices=["wl", *Tool, "all"],
        default="all",
        help="Select a tool or compare all tools on their supported cases",
    )
    mode.add_argument(
        "--benchmark",
        choices=["head-to-head", "corpus", "entry", "false-positives", "false-negatives", "all"],
        help="Select one research question or run the full study",
    )
    parser.add_argument(
        "--suite",
        choices=["synthetic", "examples", "holdout"],
        default="synthetic",
        help="Use the original cases, expanded examples or holdout workloads",
    )
    parser.add_argument("--jobs", type=int, default=1, help="Concurrent independent cases (1 to 8)")
    parser.add_argument("--cli", help="WitnessLane executable (prefers the local debug build)")
    parser.add_argument("--deadline", type=int, default=4, help="Target deadline in seconds (1 to 60)")
    parser.add_argument(
        "--tsan",
        action=argparse.BooleanOptionalAction,
        help="Also run the separate WitnessLane TSan companion",
    )
    parser.add_argument("--filter", default="", help="Substring of the case path or check name")
    parser.add_argument(
        "--list", action="store_true", help="Show the selected cases without running them"
    )
    args = parser.parse_args()
    if args.tool not in ("wl", "all") and (args.tsan is not None or args.cli):
        parser.error("--tsan and --cli apply only to WitnessLane")
    if not 1 <= args.deadline <= 60:
        parser.error("--deadline must be between 1 and 60")

    if not 1 <= args.jobs <= 8:
        parser.error("--jobs must be 1 to 8")
    return parser, args


def plan(args: argparse.Namespace) -> tuple[list[Tool | None], list[Case]]:
    tools: list[Tool | None] = (
        [None, *Tool] if args.tool == "all" else [None if args.tool == "wl" else Tool(args.tool)]
    )
    if args.against:
        tools = [None, args.against]
    pattern = args.filter.casefold()
    cases = [case for case in suite(args.suite) if pattern in f"{case.label} {case.family}".casefold()]
    if args.benchmark == "false-positives":
        cases = [case for case in cases if case.control]
    elif args.benchmark == "false-negatives":
        cases = [case for case in cases if not case.control]
    # Freeze the shared scope before either execution, independent of outcomes
    if args.against:
        cases = select(args.against, cases)
    if not cases:
        raise ValueError("No matching cases")
    return tools, cases


def scope(tool: Tool | None, cases: list[Case], study: str | None) -> list[Case]:
    if tool:
        return select(tool, cases)
    if study == "head-to-head":
        shared = {case for peer in Tool for case in select(peer, cases)}
        return [case for case in cases if case in shared]
    return cases


def describe(tool: Tool | None, cases: list[Case], supported: list[Case], corpus: bool) -> None:
    count = len(cases) if corpus else len(supported)
    detail = ""
    if tool == Tool.DELOXIDE:
        excluded = sum(case.family == "Mutex deadlock" for case in cases) - len(supported)
        detail = f" (adapted, {excluded} excluded for unsupported lock operations)"
        if corpus:
            detail = f" (adapted, {len(cases) - len(supported)} unsupported)"
    unit = "case" if count == 1 else "cases"
    print(f"{tool or 'wl'} {count} {unit}{detail}", flush=True)


def main() -> int:
    parser, args = arguments()
    study = args.benchmark
    corpus = study in ("corpus", "all")
    success = True
    native: list[Result] = []
    try:
        tools, cases = plan(args)
        if not args.list and (PROFILE / "rustup/toolchains").is_dir():
            local_environment()
        scopes = {tool: scope(tool, cases, study) for tool in tools}
        if not args.list:
            # Check both sides before spending a full suite on the first tool
            for tool, supported in scopes.items():
                if tool and (supported or (corpus and tool != Tool.DELOXIDE)):
                    toolchain(tool, PROFILE)
        local = ROOT.parents[1] / "target/debug/wl"
        cli = args.cli or (str(local) if local.is_file() else shutil.which("wl") or "wl")
        companion = bool(args.tsan)
        if None in tools and not args.list:
            if not shutil.which(cli):
                parser.error("Install WitnessLane or pass its executable with --cli")
            print(f"WitnessLane executable  {cli}")
        if study:
            print(f"Benchmark {study}  {args.jobs} job(s)")
        for tool, supported in scopes.items():
            selected = cases if corpus else supported
            name = tool or "WitnessLane"
            describe(tool, cases, supported, corpus)
            if not selected:
                if len(tools) == 1 or args.against or study == "head-to-head" and tool is None:
                    parser.error("No applicable cases for this tool")
                continue
            if args.list:
                if tool is None and companion:
                    print(f"TSan companion {len(select(Tool.TSAN, selected))} cases")
                for case in selected:
                    print(case.label, "control" if case.control else "defect", case.family, sep="  ")
                continue
            results = evaluate(tool, selected, cli, args.deadline, companion, args.jobs)
            if tool is None:
                print(f"Verified C/Rust calls  {sum(r.ffi for r in results)}/{len(results)}")
            if corpus:
                print(f"\nCorpus / {name}  {breadth(results)}")
                if any(row.primary in (Outcome.ERROR, Outcome.FALSE_POSITIVE) for row in results):
                    success = False
            # Corpus-only observations cannot change the paired comparisons
            applicable = set(supported)
            scored = [row for row in results if row.case in applicable]
            if not scored:
                continue
            print(summary(scored, name))
            success &= passed(scored)
            if tool is None:
                native = scored
            elif native and study in (None, "head-to-head", "all"):
                print(comparison(native, scored, tool))
            if study in ("entry", "all"):
                print(f"Entry points / {name}  {entry_points(scored)}")
            if study in ("false-negatives", "all") and any(not row.case.control for row in scored):
                print(f"False-negative rate / {name} (decided runs only)  {false_negatives(scored)}")
            if study in ("false-positives", "all") and any(row.case.control for row in scored):
                print(f"False-positive rate / {name} (lower is better)  {false_positives(scored)}")
                if study == "false-positives" and tool and native:
                    print(paired_alarms(native, scored, tool))
    except (OSError, ValueError) as error:
        parser.error(str(error))
    return int(not success)


if __name__ == "__main__":
    raise SystemExit(main())
