# Checks independent tool scopes and their evidence requirements
# Diagnostics must match the labeled family and a stalled run cannot prove a cycle
# Deloxide substitutions must preserve the lock requests in each supported case

from pathlib import Path

import pytest

from runner.baselines import classify, select
from runner.cases import Case, discover, suite
from runner.compiler import Tool
from runner.scoring import Outcome

RACE = Case(Path("race.rs"), "Data race", False)
SAFE = Case(Path("safe.c"), "Data race", True)
HEAP = Case(Path("release.c"), "Double free", False)
WAIT = Case(Path("cycle.rs"), "Mutex deadlock", False)


@pytest.mark.parametrize("tool", list(Tool))
def test_scope(tool: Tool) -> None:
    # Each entry language adds five race pairs and Helgrind also covers four mutex pairs
    cases = select(tool, discover())
    extra = {Tool.TSAN: 5, Tool.HELGRIND: 9}.get(tool, 0)
    assert len(cases) == 110 + 4 * extra
    for control in (True, False):
        expected = (30 if control else 25) + extra
        group = [case for case in cases if case.control == control]
        for language in (".c", ".rs"):
            assert sum(case.path.suffix == language for case in group) == expected
        assert len({case.path.with_suffix("") for case in group}) == expected
    callbacks = [case for case in cases if case.path.stem.startswith("roundtrip_")]
    assert len(callbacks) == 6 and all(case.control for case in callbacks)
    assert len({case.path.read_bytes() for case in cases}) == len(cases)


def test_asan_family() -> None:
    line = "==3==ERROR: AddressSanitizer: attempting double-free on 0x1"
    assert classify(Tool.ASAN, HEAP, 77, line) == Outcome.DETECTED
    other = "==3==ERROR: AddressSanitizer: heap-use-after-free on address 0x1"
    assert classify(Tool.ASAN, HEAP, 77, other) == Outcome.INCONCLUSIVE
    assert classify(Tool.ASAN, HEAP, 0, "") == Outcome.MISSED


def test_race_report() -> None:
    line = "WARNING: ThreadSanitizer: data race (pid=1)"
    assert classify(Tool.TSAN, RACE, 66, line) == Outcome.DETECTED
    assert classify(Tool.TSAN, SAFE, 66, line) == Outcome.FALSE_POSITIVE
    assert classify(Tool.TSAN, SAFE, 0, "") == Outcome.CLEAN


@pytest.mark.parametrize(
    "status,log",
    [
        (66, ""),
        (1, "target failed"),
        (0, "FATAL: ThreadSanitizer: failed"),
        (66, "WARNING: ThreadSanitizer: lock-order-inversion (potential deadlock)"),
    ],
)
def test_unknown_exit(status: int, log: str) -> None:
    assert classify(Tool.TSAN, SAFE, status, log) == Outcome.INCONCLUSIVE


def test_wait_callback() -> None:
    assert classify(Tool.DELOXIDE, WAIT, 86, "DELOXIDE_CYCLE") == Outcome.DETECTED
    assert classify(Tool.DELOXIDE, WAIT, 86, "") == Outcome.INCONCLUSIVE
    assert classify(Tool.DELOXIDE, WAIT, -9, "") == Outcome.INCONCLUSIVE


def test_adapted_locks() -> None:
    from runner.deloxide import adapt_c, adapt_rust

    for case in select(Tool.DELOXIDE, discover() + suite("examples") + suite("holdout")):
        source = case.path.read_text()
        if "Mutex::new(" in source:
            adapted = adapt_rust(source)
            assert adapted.count(".lock()") == source.count(".lock()") > 0
            assert adapted.count(".wait();") == source.count(".wait();") > 0
            assert adapted.count("scope.spawn(") == source.count("scope.spawn(")
        else:
            adapted = adapt_c(source)
            assert adapted.count("deloxide_lock_mutex(") == source.count("pthread_mutex_lock(")
            assert adapted.count("deloxide_unlock_mutex(") == source.count("pthread_mutex_unlock(")
            assert adapted.count("pthread_join(") == source.count("pthread_join(")


def test_rust_dependencies(tmp_path: Path) -> None:
    from runner.compiler import dependency_flags

    legacy = tmp_path / "deps"
    nightly = tmp_path / "build/serde/hash/out"
    legacy.mkdir()
    nightly.mkdir(parents=True)
    assert set(dependency_flags(tmp_path)) == {f"-Ldependency={legacy}", f"-Ldependency={nightly}"}


def test_lock_features(tmp_path: Path) -> None:
    # File and function names must not decide whether a lock operation is supported
    from runner.deloxide import adapt_c

    original = next(case for case in discover() if case.path.name == "three_way_deadlock.rs")
    source = original.path.read_text().replace("lb_three_way_deadlock", "different_entry")
    renamed = Case(tmp_path / "other.rs", original.family, False)
    renamed.path.write_text(source)
    assert select(Tool.DELOXIDE, [renamed]) == [renamed]
    assert "deloxide_init(" in adapt_c(source)
    blocked = Case(tmp_path / original.path.name, original.family, False)
    blocked.path.write_text(source.replace("pthread_mutex_lock(", "pthread_mutex_trylock ("))
    assert select(Tool.DELOXIDE, [blocked]) == []


def test_local_symbols() -> None:
    # Network symbol lookups can consume the target deadline after an alarm
    from runner.baselines import OPTIONS

    for tool in (Tool.ASAN, Tool.TSAN):
        assert OPTIONS[tool]["DEBUGINFOD_URLS"] == ""


def test_allocation_failure() -> None:
    # Both runtimes must let a failed realloc return control to the program
    from runner.baselines import OPTIONS

    for tool in (Tool.ASAN, Tool.TSAN):
        flags = OPTIONS[tool][f"{tool.upper()}_OPTIONS"].split(":")
        assert "allocator_may_return_null=1" in flags
