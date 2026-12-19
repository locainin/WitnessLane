# Checks ground truth and C/Rust pairing before execution
# A missing entry language or control can skew the comparison

import re
from collections import Counter
from hashlib import sha256
from pathlib import Path

import pytest

from runner.cases import discover, suite


def test_missing_partner(tmp_path: Path) -> None:
    (tmp_path / "data-race").mkdir()
    (tmp_path / "data-race/ordered_race_control.c").touch()
    with pytest.raises(ValueError, match="ordered_race_control"):
        discover(tmp_path)


def test_family_counts() -> None:
    cases = discover()
    assert Counter((case.family, case.control) for case in cases) == {
        (family, control): count
        for family, defects, controls in [
            ("Use after free", 22, 26),
            ("Double free", 16, 18),
            ("Invalid free", 12, 16),
            ("Data race", 60, 70),
            ("Invalid mutex operation", 8, 8),
            ("Mutex deadlock", 52, 62),
        ]
        for control, count in [(False, defects), (True, controls)]
    }


@pytest.mark.parametrize(("name", "problems"), [("synthetic", 170), ("examples", 75), ("holdout", 62)])
def test_suite_composition(name: str, problems: int) -> None:
    cases = suite(name)
    assert len(cases) == len({c.label for c in cases}) == 370
    assert sum(not c.control for c in cases) == problems
    for case in cases:
        # The project's 22 historical examples are individual programs
        if (
            name != "synthetic"
            and not case.control
            and case.path.parents[1].parent.name == "benchmarks"
        ):
            assert case.path.with_stem(case.path.stem + "_control").is_file()


def normalized_source(path: Path) -> tuple[str, str]:
    # Compare the C and Rust parts in a fixed order, even if the entry point changed
    main, other = re.split(r"^\s*/\*\s*(?:Rust|C)?\s*\n", path.read_text(), flags=re.M | re.I)
    other = other.rsplit("*/", 1)[0]

    def normalize(code: str) -> str:
        code = re.sub(r"//[^\n]*|/\*.*?\*/", " ", code, flags=re.S)
        code = re.sub(r'"(?:\\.|[^"\\])*"', '""', code)
        # Keep repeated references to the same object distinguishable from two objects
        names: dict[str, int] = {}

        def identifier(match: re.Match[str]) -> str:
            return f"x{names.setdefault(match[0], len(names))}_"

        return re.sub(r"\s+", "", re.sub(r"\b[A-Za-z_]\w*\b", identifier, code))

    entry, companion = normalize(main), normalize(other)
    return (entry, companion) if path.suffix == ".c" else (companion, entry)


def test_distinct_sources() -> None:
    # The original suite contains matched controls that differ only in an array index
    seen = set()
    structures: set[tuple[str, str]] = set()
    for name in ("synthetic", "examples", "holdout"):
        for case in suite(name):
            source = normalized_source(case.path)
            assert source not in seen, case.path
            seen.add(source)
            c, rust = source
            structure = re.sub(r"\b[0-9]\w*", "0", c), re.sub(r"\b[0-9]\w*", "0", rust)
            if name != "synthetic":
                assert structure not in structures, case.path
            structures.add(structure)


def test_pinned_sources() -> None:
    # A changed input needs a new measurement before its hash goes into the report
    root = Path(__file__).resolve().parents[2]
    paths = [case.path for name in ("synthetic", "examples", "holdout") for case in suite(name)]
    hashes = {p.relative_to(root).as_posix(): sha256(p.read_bytes()).hexdigest() for p in paths}
    assert len(set(hashes.values())) == len(paths)
    manifest = "".join(f"{p}\0{digest}\n" for p, digest in sorted(hashes.items()))
    assert sha256(manifest.encode()).hexdigest() in (root / "benchmarks/README.md").read_text()


def test_double_free_pairs() -> None:
    cases = [case for case in discover() if case.family == "Double free"]
    stems = {case.path.stem for case in cases if not case.control}
    assert {case.path.stem for case in cases if case.control} >= {f"{stem}_control" for stem in stems}


def test_barrier_pairs() -> None:
    cases = [case for case in discover() if case.path.stem.startswith("sync_")]
    assert len(cases) == 20
    assert all(case.family == "Data race" for case in cases)
    for case in cases:
        assert case.control == ("INTENTIONAL UB" not in case.path.read_text())
        if not case.control:
            assert case.path.with_stem(f"{case.path.stem}_control").is_file()


def test_worker_shutdown() -> None:
    # Spawn the entire group before waiting for native teardown and recorder cleanup
    for case in discover() + suite("holdout") + discover(Path(__file__).parents[1] / "examples"):
        source = case.path.read_text()
        spawns = source.count("scope.spawn(")
        if not spawns:
            continue
        workers = re.findall(r"let (\w+) = scope\.spawn\(", source)
        assert len(workers) == spawns, case.label
        shutdown = source.rsplit("scope.spawn(", 1)[1]
        for worker in workers:
            assert f"{worker}.join().expect(" in shutdown, case.label
