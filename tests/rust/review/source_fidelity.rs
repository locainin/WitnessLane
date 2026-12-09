// Compares plain source execution with a public CLI capture
// Covers source locations, compile-time Rust, and custom allocators
// Uses the same qualified tools as the native capture profile

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use serde_json::Value;

use crate::test_cache;

fn checked(command: &mut Command) -> Output {
    let output = command.output().expect("run command");
    assert!(
        output.status.success(),
        "command failed: {:?}\n{}",
        command,
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn capture(source: &Path, state: &Path) -> Value {
    let output = checked(
        Command::new(env!("CARGO_BIN_EXE_wl"))
            .arg(source)
            .arg("--no-tsan")
            .env("XDG_STATE_HOME", state)
            .env("XDG_CACHE_HOME", test_cache::shared_test_cache())
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY"),
    );
    let trace = String::from_utf8(output.stdout).expect("decode UTF-8");
    serde_json::from_slice(&fs::read(trace.trim()).expect("read file")).expect("parse JSON")
}

fn compare_rust(source: &str) -> Value {
    let work = tempfile::tempdir().expect("create temp dir");
    let input = work.path().join("input.rs");
    let binary = work.path().join("plain");
    fs::write(&input, source).expect("write file");
    checked(
        Command::new("rustup")
            .args(["run", "nightly-2026-08-01", "rustc", "--edition=2024"])
            .arg(&input)
            .arg("-o")
            .arg(&binary),
    );
    let plain = checked(&mut Command::new(binary));
    let recorded = capture(&input, work.path());
    assert_eq!(
        recorded["output"]["stdout"],
        String::from_utf8(plain.stdout).expect("decode UTF-8")
    );
    assert_eq!(recorded["timeline"]["supervisor"]["termination"], "exited");
    recorded
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn rust_location_macros() {
    let trace =
        compare_rust("fn main() {\n    println!(\"{}:{}:{}\", file!(), line!(), column!());\n}\n");
    assert!(
        trace["timeline"]["events"]
            .as_array()
            .expect("expected JSON array")
            .iter()
            .any(|event| event["kind"] == "scopeenter")
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn rust_const_contexts() {
    compare_rust(
        "mod witnesslane { pub const fn check(_: &str, value: bool) -> bool { value } }\nconst fn square(x: u32) -> u32 { x * x }\nconst fn read(p: *const u32) -> u32 { unsafe { *p } }\nconst VALUE: u32 = { let x = square(7); read(&x) };\nconst FLAG: bool = witnesslane::check(\"compile-time\", true);\nfn main() { println!(\"{VALUE} {FLAG}\"); }\n",
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn rust_standard_caller_location() {
    let work = tempfile::tempdir().expect("create temp dir");
    let input = work.path().join("input.rs");
    let binary = work.path().join("plain");
    fs::write(&input, "fn main() { let _ = None::<usize>.unwrap(); }\n").expect("write file");
    checked(
        Command::new("rustup")
            .args(["run", "nightly-2026-08-01", "rustc", "--edition=2024"])
            .arg(&input)
            .arg("-o")
            .arg(&binary),
    );
    let plain = Command::new(binary).output().expect("run command");
    assert!(!plain.status.success());
    let plain = String::from_utf8(plain.stderr).expect("decode UTF-8");
    let expected = plain
        .lines()
        .find_map(|line| {
            line.split_once("panicked at ")
                .map(|(_, location)| location)
        })
        .expect("find matching item");
    let recorded = capture(&input, work.path());
    assert!(
        recorded["output"]["stderr"]
            .as_str()
            .expect("expected JSON string")
            .contains(expected)
    );
    assert_eq!(recorded["timeline"]["supervisor"]["termination"], "exited");
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn rust_global_allocator() {
    compare_rust(include_str!(
        "../../fixtures/native/heap/rust-counting-allocator.rs"
    ));
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn c_host_rust_global_allocator() {
    let work = tempfile::tempdir().expect("create temp dir");
    let input = work.path().join("input.c");
    let rust = work.path().join("input.rs");
    let archive = work.path().join("libinput.a");
    let binary = work.path().join("plain");
    let rust_source = include_str!("../../fixtures/native/heap/rust-counting-allocator.rs")
        .replace(
            "fn main() {",
            "#[unsafe(no_mangle)]\npub extern \"C\" fn run_count() {",
        );
    let c_source = "extern void run_count(void);\nint main(void) { run_count(); return 0; }\n";
    fs::write(&rust, &rust_source).expect("write file");
    fs::write(&input, format!("{c_source}/*\n{rust_source}\n*/\n")).expect("write file");
    checked(
        Command::new("rustup")
            .args([
                "run",
                "nightly-2026-08-01",
                "rustc",
                "--edition=2024",
                "--crate-type=staticlib",
            ])
            .arg(&rust)
            .arg("-o")
            .arg(&archive),
    );
    checked(
        Command::new("clang")
            .arg("-std=c11")
            .arg(&input)
            .arg(&archive)
            .arg("-o")
            .arg(&binary),
    );
    let plain = checked(&mut Command::new(binary));
    let recorded = capture(&input, work.path());
    assert_eq!(
        recorded["output"]["stdout"],
        String::from_utf8(plain.stdout).expect("decode UTF-8")
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn c_location_macros() {
    let work = tempfile::tempdir().expect("create temp dir");
    let input = work.path().join("input.c");
    let binary = work.path().join("plain");
    fs::write(&input, "#include <stdio.h>\n#define WHERE() __LINE__\nint main(void) { printf(\"%s:%d\\n\", __FILE__, WHERE()); }\n").expect("write file");
    checked(
        Command::new("clang")
            .arg("-std=c11")
            .arg(&input)
            .arg("-o")
            .arg(&binary),
    );
    let plain = checked(&mut Command::new(binary));
    let recorded = capture(&input, work.path());
    assert_eq!(
        recorded["output"]["stdout"],
        String::from_utf8(plain.stdout).expect("decode UTF-8")
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn c_assert_location() {
    let work = tempfile::tempdir().expect("create temp dir");
    let input = work.path().join("input.c");
    let binary = work.path().join("plain");
    fs::write(
        &input,
        "#include <assert.h>\nint main(void) { assert(0 && \"failed\"); }\n",
    )
    .expect("write file");
    checked(
        Command::new("clang")
            .arg("-std=c11")
            .arg(&input)
            .arg("-o")
            .arg(&binary),
    );
    let plain = Command::new(binary).output().expect("run command");
    assert!(!plain.status.success());
    let expected = format!("{}:2:", input.display());
    assert!(
        String::from_utf8(plain.stderr)
            .expect("decode UTF-8")
            .contains(&expected)
    );
    let recorded = capture(&input, work.path());
    assert!(
        recorded["output"]["stderr"]
            .as_str()
            .expect("expected JSON string")
            .contains(&expected)
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn rust_self_include_rejected() {
    let cases = [
        "const TEXT: &str = include_str!(file!());\nfn main() { println!(\"{}\", TEXT.len()); }\n",
        "macro_rules! location { () => { file!() } }\nconst TEXT: &str = include_str!(location!());\nfn main() { println!(\"{}\", TEXT.len()); }\n",
    ];
    for source in cases {
        let work = tempfile::tempdir().expect("create temp dir");
        let input = work.path().join("input.rs");
        fs::write(&input, source).expect("write file");
        checked(
            Command::new("rustup")
                .args(["run", "nightly-2026-08-01", "rustc", "--edition=2024"])
                .arg(&input)
                .arg("-o")
                .arg(work.path().join("plain")),
        );
        let output = Command::new(env!("CARGO_BIN_EXE_wl"))
            .arg(&input)
            .arg("--no-tsan")
            .env("XDG_STATE_HOME", work.path())
            .env("XDG_CACHE_HOME", test_cache::shared_test_cache())
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .output()
            .expect("run command");
        assert!(
            !output.status.success(),
            "self-include must not compile from a live file"
        );
        assert!(String::from_utf8_lossy(&output.stderr).contains("Cannot freeze Rust source"));
    }
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn c_self_include_rejected() {
    let work = tempfile::tempdir().expect("create temp dir");
    let input = work.path().join("input.c");
    let source = "#ifndef REENTER\n#define REENTER\n#include __FILE__\n#undef main\n#else\n#define main main_reincluded\n#define MARKER \"original\"\n#endif\n#include <stdio.h>\nint main(void) { puts(MARKER); return 0; }\n";
    fs::write(&input, source).expect("write file");
    checked(
        Command::new("clang")
            .arg("-std=c11")
            .arg(&input)
            .arg("-o")
            .arg(work.path().join("plain")),
    );
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg(&input)
        .arg("--no-tsan")
        .env("XDG_STATE_HOME", work.path())
        .env("XDG_CACHE_HOME", test_cache::shared_test_cache())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .output()
        .expect("run command");
    assert!(
        !output.status.success(),
        "self-include must not compile from a live file"
    );
    assert!(String::from_utf8_lossy(&output.stderr).contains("Cannot freeze C source"));
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn rust_assert_scope_and_check() {
    let trace = compare_rust("fn main() { assert_eq!(2_u32, 2_u32); }\n");
    let events = trace["timeline"]["events"]
        .as_array()
        .expect("expected JSON array");
    for kind in ["scopeenter", "check", "status"] {
        assert!(
            events.iter().any(|event| event["kind"] == kind),
            "missing {kind}"
        );
    }
}
