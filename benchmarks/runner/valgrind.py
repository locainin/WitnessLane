"""Score completed Valgrind executions from a private XML report per case."""

import os
import re
import subprocess
from pathlib import Path
from xml.etree import ElementTree as ET

from .cases import Case
from .compiler import Tool
from .execution import Result
from .scoring import Outcome


def sample_access(stack: ET.Element) -> bool:
    # A call from the sample into a barrier or thread runtime is not itself a racing access
    for frame in stack.findall("frame"):
        if frame.findtext("file") in ("source.c", "source.rs"):
            return True
        # Rust volatile pointer operations and intercepted copies can precede the call site
        if not re.match(
            r"(?:read|write|copy|memcpy|memmove|memset)\b|(?:read|write|copy)_",
            frame.findtext("fn", ""),
        ):
            break
    return False


def mutex_misuse(error: ET.Element) -> bool:
    # Bind the intercepted operation to its caller, not a later "first observed" trace
    frames = error.findall("stack[1]/frame")
    if len(frames) < 2 or frames[1].findtext("file") not in ("source.c", "source.rs"):
        return False
    wrapper = re.fullmatch(r"mutex_(lock|unlock|trylock|destroy)_WRK", frames[0].findtext("fn", ""))
    if not wrapper:
        return False
    operation = wrapper[1]
    kind = error.findtext("kind")
    if kind in ("UnlockForeign", "UnlockUnlocked", "UnlockBogus"):
        return operation == "unlock"
    message = error.findtext("xwhat/text", "")
    if kind == "Misc":
        return operation == "lock" and message.endswith(
            ": Attempt to re-lock a non-recursive lock I already hold"
        )
    if kind != "PthAPIerror" or not message.endswith(f"call to pthread_mutex_{operation} failed"):
        return False
    # A busy trylock is ordinary contention, unlike destruction of a busy mutex
    reason = re.match(r"with error code [0-9]+ \((E[A-Z]+):", error.findtext("what", ""))
    allowed = {
        "lock": {"EINVAL", "EDEADLK"},
        "trylock": {"EINVAL"},
        "unlock": {"EINVAL", "EPERM"},
        "destroy": {"EINVAL", "EBUSY"},
    }
    return reason is not None and reason[1] in allowed[operation]


def family_of(tool: Tool, error: ET.Element, family: str) -> str | None:
    kind = error.findtext("kind")
    if tool == Tool.HELGRIND:
        # Keep mutex API diagnostics separate from the original race comparison
        if family == "Invalid mutex operation":
            return family if mutex_misuse(error) else None
        # Only the conflicting access stacks count, never a later allocation trace
        if kind == "Race" and any(sample_access(stack) for stack in error.findall("stack")[:2]):
            return "Data race"
        return None
    if not any(
        frame.text in ("source.c", "source.rs") for frame in error.findall("stack[1]/frame/file")
    ):
        return None
    # Memcheck uses InvalidFree for both cases. Require a specific address description
    address = error.findtext("auxwhat", "")
    if kind == "InvalidFree":
        if re.search(r" is 0 bytes inside a block of size [\d,]+ free'd$", address):
            return "Double free"
        # A stack buffer has no allocation history, even when it shares a heap cleanup path
        if address.endswith(" alloc'd") or re.fullmatch(
            r"Address 0x[\da-fA-F]+ is on thread \d+'s stack", address
        ):
            return "Invalid free"
    if (
        kind in ("InvalidRead", "InvalidWrite")
        and " inside a block " in address
        and address.endswith(" free'd")
    ):
        return "Use after free"
    return None


def classify(tool: Tool, case: Case, code: int, log: str, supported: bool) -> tuple[Outcome, str]:
    unresolved = Outcome.INCONCLUSIVE if supported else Outcome.STOPPED
    # Leave Valgrind's error-exitcode disabled so a failed target remains distinguishable
    if code:
        return unresolved, f"exit {code}"
    try:
        root = ET.fromstring(log)
    except ET.ParseError:
        return unresolved, "invalid Valgrind XML"
    if (
        root.tag != "valgrindoutput"
        or root.findtext("tool") != tool
        or [state.text for state in root.findall("status/state")] != ["RUNNING", "FINISHED"]
        or root.find("errorcounts") is None
        or root.find("fatal_signal") is not None
    ):
        return unresolved, "incomplete Valgrind execution"
    errors = root.findall("error")
    if not errors:
        if root.find("errorcounts/pair") is not None:
            return unresolved, "missing Valgrind diagnostics"
        quiet = Outcome.CLEAN if case.control else Outcome.MISSED
        return (quiet if supported else Outcome.NO_REPORT), "exit 0"
    families = [family_of(tool, error, case.family) for error in errors]
    matches = families.count(case.family)
    kinds = ", ".join(sorted({error.findtext("kind") or "unknown" for error in errors}))
    detail = f"{matches}/{len(errors)} matching reports ({kinds})"
    if supported and case.control and any(families):
        return Outcome.FALSE_POSITIVE, detail
    if supported and matches:
        return Outcome.DETECTED, detail
    return (Outcome.INCONCLUSIVE if supported else Outcome.OTHER_REPORT), detail


def run(tool: Tool, case: Case, program: Path, deadline: int, supported: bool) -> Result:
    report = program.parent / "report.xml"
    args = ["valgrind", f"--tool={tool}", "--xml=yes", f"--xml-file={report}"]
    if tool == Tool.MEMCHECK:
        # XML mode forces full leak checking. Match ASan's heap access and release scope
        args.append("--show-leak-kinds=none")
    try:
        process = subprocess.run(
            [*args, program],
            cwd=program.parent,
            # An empty URL list disables even cached symbols needed by some dynamic loaders
            env={**os.environ, "DEBUGINFOD_URLS": "file:///dev/null", "VALGRIND_OPTS": ""},
            capture_output=True,
            timeout=deadline,
            check=False,
        )
        log = report.read_text(errors="replace") if report.exists() else ""
    except subprocess.TimeoutExpired:
        verdict = Outcome.INCONCLUSIVE if supported else Outcome.STOPPED
        return Result(case, verdict, None, "target timeout")
    except OSError as error:
        return Result(case, Outcome.ERROR, None, str(error))
    verdict, detail = classify(tool, case, process.returncode, log, supported)
    if process.returncode and process.stderr.strip():
        detail += " " + process.stderr.decode(errors="replace").strip().splitlines()[0][:300]
    return Result(case, verdict, None, detail)
