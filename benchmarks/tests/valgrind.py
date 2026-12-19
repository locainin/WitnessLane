"""Check Valgrind verdicts against the benchmark's labeled programs."""

from pathlib import Path

import pytest

from runner.baselines import select
from runner.cases import Case
from runner.compiler import Tool
from runner.scoring import Outcome
from runner.valgrind import classify as score


def classify(tool: Tool, case: Case, code: int, log: str) -> Outcome:
    return score(tool, case, code, log, bool(select(tool, [case])))[0]


def report(tool: Tool, kind: str = "", location: str = "", file: str = "source.c") -> str:
    error = ""
    if kind:
        error = (
            f"<error><kind>{kind}</kind><stack><frame><file>{file}</file></frame></stack>"
            f"<auxwhat>Address 0x10 is {location}</auxwhat></error>"
        )
    return (
        f"<valgrindoutput><tool>{tool}</tool><status><state>RUNNING</state></status>"
        f"{error}<status><state>FINISHED</state></status><errorcounts/></valgrindoutput>"
    )


@pytest.mark.parametrize(
    "family,kind,where",
    [
        ("Use after free", "InvalidRead", "1 bytes inside a block of size 4 free'd"),
        ("Use after free", "InvalidWrite", "0 bytes inside a block of size 4 free'd"),
        ("Double free", "InvalidFree", "0 bytes inside a block of size 8 free'd"),
        ("Invalid free", "InvalidFree", "0 bytes after a block of size 8 alloc'd"),
        ("Invalid free", "InvalidFree", "on thread 1's stack"),
        ("Data race", "Race", ""),
    ],
)
def test_matching_alarm(family: str, kind: str, where: str) -> None:
    tool = Tool.HELGRIND if kind == "Race" else Tool.MEMCHECK
    log = report(tool, kind, where, "source.rs")
    for control in (True, False):
        case = Case(Path("entry.c"), family, control)
        assert classify(tool, case, 0, log) == (Outcome.FALSE_POSITIVE if control else Outcome.DETECTED)
        assert classify(tool, case, 0, report(tool)) == (Outcome.CLEAN if control else Outcome.MISSED)


def test_incomplete() -> None:
    case = Case(Path("entry.rs"), "Data race", True)
    log = report(Tool.HELGRIND)
    for bad in (
        "",
        log[:-1],
        log.replace("FINISHED", "RUNNING"),
        log.replace("<errorcounts/>", "<fatal_signal/><errorcounts/>"),
        log.replace("<errorcounts/>", "<errorcounts><pair/></errorcounts>"),
        report(Tool.MEMCHECK),
    ):
        assert classify(Tool.HELGRIND, case, 0, bad) == Outcome.INCONCLUSIVE
    assert classify(Tool.HELGRIND, case, 1, log) == Outcome.INCONCLUSIVE


def test_other_alarm() -> None:
    case = Case(Path("entry.rs"), "Double free", False)
    where = "1 bytes inside a block of size 4 alloc'd"
    log = report(Tool.MEMCHECK, "InvalidFree", where)
    assert classify(Tool.MEMCHECK, case, 0, log) == Outcome.INCONCLUSIVE
    log = report(Tool.HELGRIND, "Race", file="library.rs")
    assert classify(Tool.HELGRIND, case, 0, log) == Outcome.OTHER_REPORT
    race = Case(Path("entry.rs"), "Data race", False)
    assert classify(Tool.HELGRIND, race, 0, log) == Outcome.INCONCLUSIVE


def test_stack_free_requires_sample_frame_and_location() -> None:
    case = Case(Path("entry.c"), "Invalid free", False)
    stack = "on thread 2's stack"
    for location, file in [
        (stack, "library.c"),
        ("not stack'd, malloc'd or (recently) free'd", "source.c"),
    ]:
        log = report(Tool.MEMCHECK, "InvalidFree", location, file)
        assert classify(Tool.MEMCHECK, case, 0, log) == Outcome.INCONCLUSIVE
    duplicate = Case(case.path, "Double free", False)
    log = report(Tool.MEMCHECK, "InvalidFree", stack)
    assert classify(Tool.MEMCHECK, duplicate, 0, log) == Outcome.INCONCLUSIVE


def test_access_site() -> None:
    race = Case(Path("entry.rs"), "Data race", False)
    log = report(Tool.HELGRIND, "Race", file="source.rs")
    # The same caller can reach a barrier implementation and the actual volatile write
    runtime = "<frame><file>barrier.rs</file><fn>wait</fn></frame>"
    nested = log.replace("<stack>", "<stack>" + runtime)
    assert classify(Tool.HELGRIND, race, 0, nested) == Outcome.INCONCLUSIVE
    access = nested.replace("barrier.rs", "mut_ptr.rs").replace("wait", "write_volatile&lt;u8&gt;")
    assert classify(Tool.HELGRIND, race, 0, access) == Outcome.DETECTED
    assert classify(Tool.HELGRIND, race, -9, access) == Outcome.INCONCLUSIVE


def test_outside_scope() -> None:
    wait = Case(Path("entry.c"), "Mutex deadlock", False)
    log = report(Tool.HELGRIND)
    assert classify(Tool.HELGRIND, wait, 0, log) == Outcome.NO_REPORT
    assert classify(Tool.HELGRIND, wait, 1, log) == Outcome.STOPPED


@pytest.mark.parametrize(
    "kind,operation,message,code,matched",
    [
        ("UnlockForeign", "unlock", "", "", True),
        ("UnlockUnlocked", "unlock", "", "", True),
        ("Misc", "lock", "Thread #1: Attempt to re-lock a non-recursive lock I already hold", "", True),
        ("PthAPIerror", "lock", "Thread #1's call to pthread_mutex_lock failed", "EINVAL", True),
        ("PthAPIerror", "unlock", "Thread #2's call to pthread_mutex_unlock failed", "EPERM", True),
        ("PthAPIerror", "lock", "Thread #1's call to pthread_mutex_lock failed", "ENOMEM", False),
        ("PthAPIerror", "trylock", "Thread #1's call to pthread_mutex_trylock failed", "EBUSY", False),
        ("PthAPIerror", "lock", "Thread #1's call to pthread_join failed", "EINVAL", False),
        ("Misc", "lock", "Thread #1: Exiting thread still holds 1 lock", "", False),
        ("LockOrder", "lock", "", "", False),
    ],
)
def test_mutex_diagnostic(kind: str, operation: str, message: str, code: str, matched: bool) -> None:
    case = Case(Path("entry.c"), "Invalid mutex operation", False)
    log = report(Tool.HELGRIND, kind).replace(
        "<stack>",
        f"<xwhat><text>{message}</text></xwhat><what>with error code 22 ({code}: detail)</what>"
        f"<stack><frame><fn>mutex_{operation}_WRK</fn><file>hg_intercepts.c</file></frame>",
    )
    expected = Outcome.DETECTED if matched else Outcome.INCONCLUSIVE
    assert classify(Tool.HELGRIND, case, 0, log) == expected
    if matched:
        runtime = log.replace("source.c", "library.rs")
        assert classify(Tool.HELGRIND, case, 0, runtime) == Outcome.INCONCLUSIVE
        race = Case(Path("control.c"), "Data race", True)
        assert classify(Tool.HELGRIND, race, 0, log) == Outcome.INCONCLUSIVE


def test_mutex_scope() -> None:
    case = Case(Path("entry.rs"), "Invalid mutex operation", True)
    assert classify(Tool.HELGRIND, case, 0, report(Tool.HELGRIND)) == Outcome.CLEAN
    race = report(Tool.HELGRIND, "Race")
    assert classify(Tool.HELGRIND, case, 0, race) == Outcome.INCONCLUSIVE
