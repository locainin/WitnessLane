// What: Checks that recorder headers/assets are staged with receipt digests and compile cleanly standalone.
// Why: Verifies the Rust CLI/runtime contract for staged recorder assets against real files, digests, and C compilation.
// Expected: Every staged asset matches its manifest digest and builds/runs cleanly in isolation.

use std::fs;
use std::path::PathBuf;
use std::process::Command;

use sha2::{Digest, Sha256};
use witnesslane::compile::{Builder, asset_digests};
use witnesslane::toolchain::{CaptureProfile, Toolchain};

#[test]
fn stages_recorder_build_id_header() {
    let work = tempfile::tempdir().expect("create temp dir");
    let toolchain = Toolchain {
        rustc: PathBuf::default(),
        cargo: PathBuf::default(),
        clang: PathBuf::default(),
        symbolizer: PathBuf::default(),
        rust_version: String::new(),
        clang_version: String::new(),
        sysroot: PathBuf::default(),
    };
    Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe)
        .stage_helpers()
        .expect("run compiler builder");
    let expected = include_bytes!("../../../native/recorder/libc-build-id.h");
    assert_eq!(
        std::fs::read(work.path().join("libc-build-id.h")).expect("read file"),
        expected
    );
    assert_eq!(
        asset_digests().get("libc-build-id.h"),
        Some(&format!("{:x}", Sha256::digest(expected)))
    );
}

fn count_files(dir: &std::path::Path) -> usize {
    std::fs::read_dir(dir)
        .expect("read directory")
        .map(|entry| {
            let path = entry.expect("read directory").path();
            if path.is_dir() { count_files(&path) } else { 1 }
        })
        .sum()
}

#[test]
fn stages_manifest_assets_with_receipt_digests() {
    let work = tempfile::tempdir().expect("create temp dir");
    let toolchain = Toolchain {
        rustc: PathBuf::default(),
        cargo: PathBuf::default(),
        clang: PathBuf::default(),
        symbolizer: PathBuf::default(),
        rust_version: String::new(),
        clang_version: String::new(),
        sysroot: PathBuf::default(),
    };
    Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe)
        .stage_helpers()
        .expect("run compiler builder");
    let manifest = include_str!("../../../src/compile/assets.tsv");
    let digests = asset_digests();
    assert_eq!(digests.len(), manifest.lines().count());
    assert_eq!(count_files(work.path()), digests.len());
    for line in manifest.lines() {
        let (name, source) = line.split_once('\t').expect("split delimiter");
        let expected = std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(source))
            .expect("read file");
        assert_eq!(
            std::fs::read(work.path().join(name)).expect("read file"),
            expected,
            "{name}"
        );
        assert_eq!(
            digests[name],
            format!("{:x}", Sha256::digest(&expected)),
            "{name}"
        );
    }
}

#[test]
fn staged_recorder_compiles() {
    let work = tempfile::tempdir().expect("create temp dir");
    let toolchain = Toolchain {
        rustc: PathBuf::default(),
        cargo: PathBuf::default(),
        clang: PathBuf::default(),
        symbolizer: PathBuf::default(),
        rust_version: String::new(),
        clang_version: String::new(),
        sysroot: PathBuf::default(),
    };
    Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe)
        .stage_helpers()
        .expect("run compiler builder");

    // Build in the staging directory so local source paths cannot hide a missing header
    fs::write(
        work.path().join("main.c"),
        "#define _GNU_SOURCE\n#include \"locks.h\"\n#include \"witness.h\"\n\
         static void *worker(void *value) { return value; }\n\
         int main(void) {\n\
           pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;\n\
           pthread_t thread; pthread_barrier_t barrier;\n\
           witness_event(WITNESS_READ, \"main\", 7, 0);\n\
           if (witness_mutex_lock(&mutex, \"main\") || witness_mutex_unlock(&mutex, \"main\")) return 1;\n\
           if (witness_thread_create(&thread, 0, worker, 0, \"worker\") || witness_thread_join(thread, 0, \"main\")) return 2;\n\
           if (witness_barrier_init(&barrier, 0, 1, \"main\")) return 3;\n\
           int result = witness_barrier_wait(&barrier, \"main\");\n\
           if (result != 0 && result != PTHREAD_BARRIER_SERIAL_THREAD) return 4;\n\
           return witness_barrier_destroy(&barrier, \"main\");\n\
         }\n",
    )
    .expect("write staged runtime probe");
    let output = Command::new("cc")
        .current_dir(work.path())
        .args([
            "-std=c11",
            "-O1",
            "-Werror",
            "-pthread",
            "-DWITNESS_TRANSPORT_TEST_LEGACY",
            "main.c",
            "witness.c",
            "witness-events.c",
            "transport.c",
            "locks.c",
            "lock-threads.c",
            "lock-barriers.c",
            "-o",
            "runtime-probe",
        ])
        .output()
        .expect("run command");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let run = Command::new(work.path().join("runtime-probe"))
        .status()
        .expect("run staged runtime probe");
    assert!(run.success(), "staged runtime probe failed: {run}");
}
