// Tests the public WitnessLane command line
// Checks help, input errors and recording access
// Runs the built binary with temporary test files

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

#[test]
fn help_shows_short_workflow() {
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg("--help")
        .output()
        .expect("run command");
    let help = String::from_utf8(output.stdout).expect("decode UTF-8");

    assert!(output.status.success());
    assert!(help.contains("wl <source.c|source.rs>"));
    assert!(help.contains("wl doctor"));
    assert!(help.contains("--tsan"));
    assert!(help.contains("--no-tsan"));
    assert!(help.contains("--tsan-companion"));
    assert!(!help.contains("wl analyze"));
    assert!(!help.contains("--models"));
    assert!(!help.contains("--expect-true"));
}

#[test]
fn accepts_detector_option() {
    for args in [
        ["missing-file.c", "--tsan"],
        ["--tsan", "missing-file.c"],
        ["missing-file.c", "--tsan-companion"],
        ["--tsan-companion", "missing-file.c"],
        ["missing-file.c", "--no-tsan"],
        ["--no-tsan", "missing-file.c"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_wl"))
            .args(args)
            .output()
            .expect("run command");
        assert!(!output.status.success());
        assert!(
            !String::from_utf8_lossy(&output.stderr).contains("Invalid or repeated capture option")
        );
    }
    for options in [
        ["--tsan", "--tsan"],
        ["--tsan-companion", "--tsan-companion"],
        ["--tsan-companion", "--tsan"],
        ["--no-tsan", "--tsan-companion"],
        ["--tsan", "--tsan-companion"],
        ["--tsan-companion", "--no-tsan"],
        ["--no-tsan", "--no-tsan"],
        ["--tsan", "--no-tsan"],
        ["--no-tsan", "--tsan"],
    ] {
        let repeated = Command::new(env!("CARGO_BIN_EXE_wl"))
            .arg("missing-file.c")
            .args(options)
            .output()
            .expect("run command");
        assert!(!repeated.status.success());
        assert!(
            String::from_utf8_lossy(&repeated.stderr)
                .contains("Invalid or repeated capture option")
        );
    }
}

#[test]
fn missing_source_reports_error() {
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg("missing-file.c")
        .output()
        .expect("run command");

    assert!(!output.status.success());
    assert_ne!(output.stderr, [] as [u8; 0]);
}

#[test]
fn requires_environment_assignment() {
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .args(["missing-file.c", "--env", "WL_CONFIG"])
        .output()
        .expect("run command");

    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("NAME=VALUE"));
}

#[test]
fn rejects_invalid_capture_options() {
    for (option, value) in [
        ("--archive-mib", "257"),
        ("--deadline", "61"),
        ("--focus-lines", "1,1"),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_wl"))
            .args(["missing-file.c", option, value])
            .output()
            .expect("run command");
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains(option));
    }
}

#[test]
fn rejects_retired_properties() {
    for option in ["--models", "--expect-true"] {
        let output = Command::new(env!("CARGO_BIN_EXE_wl"))
            .args(["missing-file.c", option, "value"])
            .output()
            .expect("run command");
        assert!(!output.status.success());
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("Invalid or repeated capture option")
        );
    }
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .args(["view", "trace.json", "--models", "value"])
        .output()
        .expect("run command");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("one recording path"));
}

#[test]
fn doctor_requires_observer() {
    use std::os::unix::fs::symlink;
    let directory = tempfile::tempdir().expect("create temp dir");
    let clang = std::env::split_paths(&std::env::var_os("PATH").expect("read env var"))
        .map(|path| path.join("clang"))
        .find(|path| path.is_file())
        .expect("find matching item");
    symlink(clang, directory.path().join("clang")).expect("create symlink");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg("doctor")
        .env("PATH", directory.path())
        .output()
        .expect("run command");
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("clang++"), "{error}");
    assert!(!error.contains("rustup"));
}

#[test]
fn doctor_rejects_broken_compiler() {
    use std::os::unix::fs::symlink;
    let directory = tempfile::tempdir().expect("create temp dir");
    let paths = std::env::var_os("PATH").expect("read env var");
    for name in ["clang", "llvm-config", "opt"] {
        let executable = std::env::split_paths(&paths)
            .map(|path| path.join(name))
            .find(|path| path.is_file())
            .expect("find matching item");
        symlink(executable, directory.path().join(name)).expect("create symlink");
    }
    let cxx = directory.path().join("clang++");
    fs::write(&cxx, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'clang version 23.1.5'; exit 0; fi\necho 'compiler smoke sentinel' >&2\nexit 1\n").expect("write file");
    fs::set_permissions(cxx, fs::Permissions::from_mode(0o700)).expect("set permissions");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg("doctor")
        .env("PATH", directory.path())
        .output()
        .expect("run command");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("compiler smoke sentinel"));
}

#[test]
fn views_readonly_recording() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let source_dir = directory.path().join("readonly");
    let cache = directory.path().join("cache");
    fs::create_dir(&source_dir).expect("create directory");
    let recording = source_dir.join("trace.json");
    fs::copy(
        "tests/fixtures/recordings/native-findings/c-lost-update-recording.json",
        &recording,
    )
    .expect("copy file");
    fs::set_permissions(&source_dir, fs::Permissions::from_mode(0o500)).expect("set permissions");
    let output = Command::new(env!("CARGO_BIN_EXE_wl"))
        .arg("view")
        .arg(&recording)
        .env("XDG_CACHE_HOME", &cache)
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .output()
        .expect("run command");
    fs::set_permissions(&source_dir, fs::Permissions::from_mode(0o700)).expect("set permissions");

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let html = String::from_utf8(output.stdout).expect("decode UTF-8");
    assert!(std::path::Path::new(html.trim()).is_file());
    assert!(std::path::Path::new(html.trim()).starts_with(&cache));
}
