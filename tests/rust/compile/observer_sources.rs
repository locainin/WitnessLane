// Tests compiler observer setup and failure classification
// Checks the pinned LLVM flags and build outcomes
// Uses controlled command results without building targets

use std::path::PathBuf;

use witnesslane::compile::{Builder, compiler_config_flags, compiler_pass_snapshot};
use witnesslane::toolchain::{CaptureProfile, Toolchain};

#[test]
fn requires_pinned_llvm_flags() {
    let output = "23.1.5\n-I/usr/include -std=c++17\n-L/usr/lib\n-lLLVM-23\n";
    assert_eq!(
        compiler_config_flags(output).expect("parse compiler flags"),
        ["-I/usr/include", "-std=c++17", "-L/usr/lib", "-lLLVM-23"]
    );
    assert_eq!(
        compiler_config_flags("22.0.0\n-I/usr/include\n")
            .expect_err("operation should fail")
            .to_string(),
        "Compiler observer LLVM version changed"
    );
    assert_eq!(
        compiler_config_flags("23.1.5\n")
            .expect_err("operation should fail")
            .to_string(),
        "Compiler observer flags are unavailable"
    );
}

fn expected_compiler_pass_source() -> String {
    let mut expanded = include_str!("../../../tools/capture/llvm-observer/pass.cpp").to_owned();
    for (name, header) in [
        (
            "threads/rust-mutex.h",
            include_str!("../../../tools/capture/llvm-observer/threads/rust-mutex.h"),
        ),
        (
            "heap/model.h",
            include_str!("../../../tools/capture/llvm-observer/heap/model.h"),
        ),
        (
            "threads/sync.h",
            include_str!("../../../tools/capture/llvm-observer/threads/sync.h"),
        ),
        (
            "process/provider.h",
            include_str!("../../../tools/capture/llvm-observer/process/provider.h"),
        ),
        (
            "process/targets.h",
            include_str!("../../../tools/capture/llvm-observer/process/targets.h"),
        ),
        (
            "threads/profile.h",
            include_str!("../../../tools/capture/llvm-observer/threads/profile.h"),
        ),
        (
            "heap/pointer-proof.h",
            include_str!("../../../tools/capture/llvm-observer/heap/pointer-proof.h"),
        ),
        (
            "threads/handoffs.h",
            include_str!("../../../tools/capture/llvm-observer/threads/handoffs.h"),
        ),
        (
            "threads/mixed-custody.h",
            include_str!("../../../tools/capture/llvm-observer/threads/mixed-custody.h"),
        ),
        (
            "process/recorder.h",
            include_str!("../../../tools/capture/llvm-observer/process/recorder.h"),
        ),
        (
            "heap/transfers.h",
            include_str!("../../../tools/capture/llvm-observer/heap/transfers.h"),
        ),
        (
            "heap/analysis.h",
            include_str!("../../../tools/capture/llvm-observer/heap/analysis.h"),
        ),
        (
            "process/mixed.h",
            include_str!("../../../tools/capture/llvm-observer/process/mixed.h"),
        ),
        (
            "pass/context.h",
            include_str!("../../../tools/capture/llvm-observer/pass/context.h"),
        ),
        (
            "pass/process-boundaries.h",
            include_str!("../../../tools/capture/llvm-observer/pass/process-boundaries.h"),
        ),
        (
            "pass/heap-instrument.h",
            include_str!("../../../tools/capture/llvm-observer/pass/heap-instrument.h"),
        ),
        (
            "pass/instruction-instrument.h",
            include_str!("../../../tools/capture/llvm-observer/pass/instruction-instrument.h"),
        ),
    ] {
        let marker = format!("#include \"{name}\"");
        assert_eq!(expanded.matches(&marker).count(), 1);
        expanded = expanded.replace(&marker, header);
    }
    expanded
}

#[test]
fn records_full_observer_source() {
    let snapshot = compiler_pass_snapshot().expect("operation should succeed");
    let expected = expected_compiler_pass_source();
    assert!(
        snapshot == expected,
        "Compiler snapshot did not inline every observer header exactly"
    );
}

#[test]
fn stages_runtime_sources() {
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
    let builder = Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe);
    builder.stage_helpers().expect("run compiler builder");
    for (staged, original) in [
        ("observer-pass.cpp", "pass.cpp"),
        ("observer-bridge.c", "native-bridge.c"),
        (
            "process-provider-effects.json",
            "process-provider-effects.json",
        ),
        ("threads/rust-mutex.h", "threads/rust-mutex.h"),
        ("pass/context.h", "pass/context.h"),
        ("rust-pthread-custody.rs", "rust/pthread-custody.rs"),
    ] {
        assert_eq!(
            std::fs::read(work.path().join(staged)).expect("read file"),
            std::fs::read(std::path::Path::new("tools/capture/llvm-observer").join(original))
                .expect("read file"),
            "staged compiler input differs: {staged}"
        );
    }
    for name in ["transport.c", "transport.h"] {
        assert_eq!(
            std::fs::read(work.path().join(name)).expect("read file"),
            std::fs::read(std::path::Path::new("native/recorder").join(name)).expect("read file")
        );
    }
}

#[test]
fn runtime_helper_flags() {
    let work = tempfile::tempdir().expect("create temp dir");
    let clang = std::env::split_paths(&std::env::var_os("PATH").expect("PATH is required"))
        .map(|directory| directory.join("clang"))
        .find(|path| path.is_file())
        .expect("clang is required");
    let toolchain = Toolchain {
        rustc: PathBuf::default(),
        cargo: PathBuf::default(),
        clang: clang.clone(),
        symbolizer: PathBuf::default(),
        rust_version: String::new(),
        clang_version: String::new(),
        sysroot: PathBuf::default(),
    };
    for (profile, sanitized) in [
        (CaptureProfile::Observe, false),
        (CaptureProfile::ObserveTsan, true),
    ] {
        let mut builder = Builder::with_profile(&toolchain, work.path(), profile);
        builder.stage_helpers().expect("run compiler builder");
        builder.helpers(false).expect("run compiler builder");
        let helpers = [
            ("witness.c", "recorder.o"),
            ("witness-events.c", "witness-events.o"),
            ("transport.c", "transport.o"),
            ("locks.c", "locks.o"),
            ("lock-threads.c", "lock-threads.o"),
            ("lock-barriers.c", "lock-barriers.o"),
        ];
        assert_eq!(builder.commands.len(), helpers.len() * 2);
        for (input, output) in helpers {
            let source = work.path().join(input).to_string_lossy().into_owned();
            let ir = work
                .path()
                .join(input.replace(".c", ".ll"))
                .to_string_lossy()
                .into_owned();
            let object = work.path().join(output).to_string_lossy().into_owned();
            let matching: Vec<_> = builder
                .commands
                .iter()
                .filter(|command| command.contains(&source))
                .collect();
            assert_eq!(matching.len(), 1, "compile {input} once");
            let command = matching[0];
            assert_eq!(command.first().map(String::as_str), clang.to_str());
            for flag in [
                "-std=c11",
                "-g",
                "-O1",
                "-pthread",
                "-fno-omit-frame-pointer",
                "-S",
                "-emit-llvm",
            ] {
                assert!(
                    command.iter().any(|arg| arg == flag),
                    "{input} missing {flag}"
                );
            }
            assert!(command.windows(2).any(|args| args == ["-o", ir.as_str()]));
            assert!(builder.commands.iter().any(|command| {
                command
                    .windows(2)
                    .any(|args| args == ["-o", object.as_str()])
                    && command.contains(&ir)
                    && command.contains(&"-c".to_owned())
            }));
            assert_eq!(
                command.iter().any(|arg| arg == "-fsanitize=thread"),
                sanitized
            );
        }
    }
}
