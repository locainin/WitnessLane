"""Check tool discovery without requiring the research machine's installations."""

import sys
from pathlib import Path

import pytest

import main
from runner import compiler
from runner.cases import Case
from runner.compiler import Tool, toolchain


@pytest.fixture
def tools(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    # Only the tools placed on this PATH should be visible to the runner
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))
    monkeypatch.setattr(main, "PROFILE", tmp_path / "absent")
    for name in ("clang", "rustc", "valgrind", "bun"):
        (tmp_path / name).symlink_to(sys.executable)
    rustup = tmp_path / "rustup"
    rustup.write_text(
        f"#!{sys.executable}\nimport os, sys\n"
        "assert os.environ['RUSTUP_AUTO_INSTALL'] == '0'\n"
        "assert sys.argv[1:] == ['which', '--toolchain', 'nightly-2026-08-01', 'rustc']\n"
        "print(os.path.join(os.environ['PATH'], 'rustc'))\n"
    )
    rustup.chmod(0o700)
    return tmp_path


def test_memcheck_compilers(tools: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    commands: list[list[str]] = []

    def compile_step(args: list[str], directory: Path) -> str:
        if args[1] == "extract":
            return str(directory / "work")
        commands.append(args)
        return ""

    monkeypatch.setattr(compiler, "checked", compile_step)
    case = Case(Path("control.c"), "Use after free", True)
    compiler.build(Tool.MEMCHECK, case, main.PROFILE, tools)
    assert [command[0] for command in commands] == [str(tools / "rustc"), str(tools / "clang")]
    assert f"-Clinker={tools / 'clang'}" in commands[0]


def test_missing_nightly(
    tools: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    (tools / "rustup").write_text(f"#!{sys.executable}\nraise SystemExit(1)\n")
    monkeypatch.setattr(
        sys, "argv", ["main.py", "--tool", "memcheck", "--filter", "copied_value_control.c"]
    )
    with pytest.raises(SystemExit) as error:
        main.main()
    assert error.value.code == 2
    assert "rustup toolchain install nightly-2026-08-01" in capsys.readouterr().err


@pytest.mark.parametrize("name", ["clang", "rustup", "valgrind", "bun"])
def test_missing_command(tools: Path, name: str) -> None:
    (tools / name).unlink()
    with pytest.raises(ValueError, match=f"(?i){name}"):
        toolchain(Tool.MEMCHECK, main.PROFILE)


def test_tsan_cache(tools: Path) -> None:
    root = tools / "cache/witnesslane/tsan"
    with pytest.raises(ValueError, match="wl setup"):
        toolchain(Tool.TSAN, main.PROFILE)
    (root / "gen-test/lib").mkdir(parents=True)
    (root / "active").write_text("gen-../outside")
    with pytest.raises(ValueError, match="wl setup"):
        toolchain(Tool.TSAN, main.PROFILE)
    (root / "active").write_text("gen-test\n")
    assert toolchain(Tool.TSAN, main.PROFILE).tsan == root / "gen-test"


def test_deloxide_directory(tools: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    crate = tools / "crate"
    monkeypatch.setenv("DELOXIDE_DIR", str(crate))
    with pytest.raises(ValueError, match="DELOXIDE_DIR"):
        toolchain(Tool.DELOXIDE, main.PROFILE)
    for name in ("include/deloxide.h", "target/debug/libdeloxide.so", "target/debug/libdeloxide.rlib"):
        path = crate / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    assert toolchain(Tool.DELOXIDE, main.PROFILE).deloxide == crate
