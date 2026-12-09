// What: Tests compares local target file access with an ordinary execution (relative input, relative output, native home and tmpdir).
// Why: Verifies the Rust CLI/runtime contract for compares local target file access with an ordinary execution against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use serde_json::Value;

fn checked(command: &mut Command) -> Output {
    let output = command.output().expect("run command");
    assert!(
        output.status.success(),
        "{command:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn compile(work: &Path, source: &str) {
    fs::write(work.join("program.c"), source).expect("write file");
    checked(
        Command::new("clang")
            .current_dir(work)
            .args(["program.c", "-o", "plain"]),
    );
}

fn capture(work: &Path, target_env: Option<&str>) -> Value {
    let mut command = Command::new(env!("CARGO_BIN_EXE_wl"));
    command
        .current_dir(work)
        .args(["program.c", "--no-tsan"])
        .env("HOME", work)
        .env("TMPDIR", work)
        .env("XDG_STATE_HOME", work.join("state"))
        .env("XDG_CACHE_HOME", crate::test_cache::shared_test_cache())
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY");
    if let Some(target_env) = target_env {
        command.args(["--env", target_env]);
    }
    let output = checked(&mut command);
    let path = String::from_utf8(output.stdout).expect("decode UTF-8");
    serde_json::from_slice(&fs::read(path.trim()).expect("read file")).expect("parse JSON")
}

fn relative_io() -> (tempfile::TempDir, Output, Value) {
    let work = tempfile::tempdir().expect("create temp dir");
    compile(
        work.path(),
        r#"#include <stdio.h>

int main(void) {
    char input[64];
    FILE *source = fopen("input.txt", "r");
    if (source != NULL && fgets(input, sizeof(input), source) != NULL) {
        printf("input: %s", input);
    } else {
        puts("input unavailable");
    }
    if (source != NULL) fclose(source);

    FILE *output = fopen("output.txt", "w");
    if (output == NULL) return 1;
    fputs("saved output\n", output);
    return fclose(output) != 0;
}
"#,
    );
    fs::write(work.path().join("input.txt"), "hello from caller\n").expect("write file");
    let plain = checked(Command::new(work.path().join("plain")).current_dir(work.path()));
    assert_eq!(
        fs::read(work.path().join("output.txt")).expect("read file"),
        b"saved output\n"
    );
    fs::remove_file(work.path().join("output.txt")).expect("remove file");
    let recorded = capture(work.path(), None);
    (work, plain, recorded)
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn relative_input() {
    let (_work, plain, recorded) = relative_io();
    assert_eq!(recorded["timeline"]["supervisor"]["code"], "0");
    assert_eq!(
        recorded["output"]["stdout"],
        String::from_utf8(plain.stdout).expect("decode UTF-8")
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn relative_output() {
    let (work, _plain, recorded) = relative_io();
    assert_eq!(recorded["timeline"]["supervisor"]["code"], "0");
    assert_eq!(
        fs::read(work.path().join("output.txt")).expect("read file"),
        b"saved output\n"
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn native_home_and_tmpdir() {
    let work = tempfile::tempdir().expect("create temp dir");
    compile(
        work.path(),
        r#"#include <stdio.h>
#include <stdlib.h>

int main(void) {
    const char *home = getenv("HOME");
    const char *temporary = getenv("TMPDIR");
    if (home == NULL || temporary == NULL) return 1;
    printf("home=%s\ntmp=%s\n", home, temporary);
    return 0;
}
"#,
    );
    let plain = checked(
        Command::new(work.path().join("plain"))
            .current_dir(work.path())
            .env("HOME", work.path())
            .env("TMPDIR", work.path()),
    );
    let recorded = capture(work.path(), None);
    assert_eq!(recorded["timeline"]["supervisor"]["code"], "0");
    assert_eq!(
        recorded["output"]["stdout"],
        String::from_utf8(plain.stdout).expect("decode UTF-8")
    );
}

#[test]
#[ignore = "requires the qualified compiler observer"]
fn public_recorder_token_is_preserved() {
    let work = tempfile::tempdir().expect("create temp dir");
    compile(
        work.path(),
        r#"// Checks that public target input and private bootstrap metadata stay separate

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(void) {
    const char *value = getenv("WL_RECORDER_TOKEN");
    if (!value || getenv("WL_OBSERVER_TRANSPORT")) return 1;
    int file = open("/proc/self/environ", O_RDONLY);
    if (file < 0) return 2;
    char bytes[8192];
    ssize_t count = read(file, bytes, sizeof(bytes));
    if (close(file) != 0 || count < 0) return 3;
    static const char secret[] = "WL_OBSERVER_TRANSPORT=";
    for (ssize_t index = 0; index + (ssize_t)(sizeof(secret) - 1) <= count; ++index) {
        if (memcmp(bytes + index, secret, sizeof(secret) - 1) == 0) return 4;
    }
    return printf("token=%s\n", value) < 0;
}
"#,
    );
    let plain = checked(
        Command::new(work.path().join("plain"))
            .current_dir(work.path())
            .env("WL_RECORDER_TOKEN", "public-value")
            .env_remove("WL_OBSERVER_TRANSPORT"),
    );
    let recorded = capture(work.path(), Some("WL_RECORDER_TOKEN=public-value"));
    assert_eq!(recorded["timeline"]["supervisor"]["code"], "0");
    assert_eq!(
        recorded["output"]["stdout"],
        String::from_utf8(plain.stdout).expect("decode UTF-8")
    );
    assert_eq!(
        recorded["targetEnv"],
        serde_json::json!([["WL_RECORDER_TOKEN", "public-value"]])
    );
}
