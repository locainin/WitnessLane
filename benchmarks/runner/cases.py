"""Load paired workloads and the selected single-entry project examples."""

from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "synthetic"
FAMILIES = {
    "use-after-free": "Use after free",
    "double-free": "Double free",
    "invalid-free": "Invalid free",
    "data-race": "Data race",
    "invalid-mutex-operation": "Invalid mutex operation",
    "mutex-deadlock": "Mutex deadlock",
}


@dataclass(frozen=True)
class Case:
    path: Path
    family: str
    control: bool

    @property
    def label(self) -> str:
        return f"{self.path.parent.name}/{self.path.name}"


# Freeze the example sample before running tools. Omit the 28 near-duplicates
# of the original suite and keep the project's existing labels
EXAMPLES = {
    "data-race": (
        "memcpy_overlap.c",
        "one_side_locked.c",
        "partial_overlap_ffi.rs",
        "rust_static_mut.rs",
        "rust_unsafecell_heap.rs",
        "struct_double_field.c",
    ),
    "deadlock": (
        "c_fnptr_deadlock.c",
        "callback_reentry_ffi.c",
        "mixed_ffi_pthread_cycle.rs",
        "rust_dyn_trait_deadlock.rs",
        "rust_std_three_way_ffi.rs",
        "shutdown_cycle_ffi.rs",
    ),
    "double-free": ("array_helper_double_free.c",),
    "false-positives": ("handoff_history_control.rs",),
    "invalid-free": ("interior_struct_field.c", "one_past_end_rust_ffi.rs"),
    "mutex-misuse": ("cross_thread_post_destroy.c", "fnptr_invalid_unlock.c", "post_destroy_ffi.rs"),
    "use-after-free": (
        "callback_fnptr_uaf.c",
        "cross_ffi_c_alloc_rust_read.rs",
        "rust_atomic_rawptr_uaf.rs",
    ),
}


def suite(name: str) -> list[Case]:
    cases = discover(ROOT.parent / name)
    if name != "examples":
        return cases
    families = {
        "deadlock": "mutex-deadlock",
        "false-positives": "mutex-deadlock",
        "mutex-misuse": "invalid-mutex-operation",
    }
    for folder, names in EXAMPLES.items():
        for file in names:
            path = ROOT.parents[1] / "examples" / folder / file
            if not path.is_file():
                raise ValueError(f"Missing example {path}")
            cases.append(
                Case(path, FAMILIES[families.get(folder, folder)], folder == "false-positives")
            )
    return cases


def discover(root: Path = ROOT) -> list[Case]:
    cases = []
    for path in sorted(root.rglob("*")):
        if path.suffix not in {".c", ".rs"} or not path.is_file():
            continue
        family = FAMILIES.get(path.parent.name)
        if not family or path.parent.parent != root:
            raise ValueError(f"Unknown case family for {path}")
        # Validate both entry points before applying any command-line filter
        partner = path.with_suffix(".rs" if path.suffix == ".c" else ".c")
        if not partner.is_file():
            raise ValueError(f"Missing paired case {partner}")
        cases.append(Case(path, family, path.stem.endswith("_control")))
    return cases
