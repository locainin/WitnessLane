// Tests validation of the local compiler toolchain
// Builds temporary standard-library manifest inputs
// Checks pinned versions and retained output identities

use std::fs;

use witnesslane::toolchain::{
    CaptureProfile, STDLIB_CRATES, Toolchain, collect_built_libraries, create_manifest,
    verify_manifest,
};

#[test]
fn checks_qualified_banners() {
    use std::os::unix::fs::PermissionsExt;
    if let Some(expected) = std::env::var_os("WL_TEST_QUALIFIED_BANNERS") {
        let result = Toolchain::discover_for(false, CaptureProfile::Observe)
            .and_then(|_| witnesslane::compile::CompilerTools::discover().map(|_| ()));
        assert_eq!(result.is_ok(), expected == "accepted", "{result:?}");
        return;
    }
    let directory = tempfile::tempdir().expect("create temp dir");
    for (clang, opt, config, accepted) in [
        (
            "clang version 23.1.5",
            "LLVM version 23.1.5",
            "23.1.5",
            true,
        ),
        (
            "clang version 23.1.5 (vendor build)",
            "LLVM version 23.1.5 (vendor build)",
            "23.1.5",
            true,
        ),
        (
            "clang version 23.1.50",
            "LLVM version 23.1.5",
            "23.1.5",
            false,
        ),
        (
            "clang version 23.1.5",
            "LLVM version 23.1.5",
            "23.1.6",
            false,
        ),
    ] {
        for (name, version) in [
            ("clang", clang),
            ("clang++", clang),
            ("opt", opt),
            ("llvm-config", config),
        ] {
            let path = directory.path().join(name);
            fs::write(&path, format!("#!/bin/sh\nprintf '%s\\n' '{version}'\n"))
                .expect("write file");
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).expect("set permissions");
        }
        let output =
            std::process::Command::new(std::env::current_exe().expect("locate test executable"))
                .args(["--exact", "toolchain::checks_qualified_banners"])
                .env("PATH", directory.path())
                .env(
                    "WL_TEST_QUALIFIED_BANNERS",
                    if accepted { "accepted" } else { "rejected" },
                )
                .output()
                .expect("run command");
        assert!(
            output.status.success(),
            "{clang} / {opt} / {config}: {}",
            String::from_utf8_lossy(&output.stdout)
        );
    }
}

#[test]
fn detects_rustc_development() {
    let work = tempfile::tempdir().expect("create temp dir");
    let root = work.path().join("compiler");
    let target = root.join("lib/rustlib/x86_64-unknown-linux-gnu/lib");
    let toolchain = Toolchain {
        rustc: root.join("bin/rustc"),
        cargo: root.join("bin/cargo"),
        clang: "clang".into(),
        symbolizer: "symbolizer".into(),
        rust_version: "rust".into(),
        clang_version: "clang".into(),
        sysroot: work.path().join("separate-target-sysroot"),
    };
    assert_eq!(
        toolchain.compiler_sysroot().expect("join worker thread"),
        root
    );
    assert!(!toolchain.has_rustc_dev().expect("join worker thread"));
    fs::create_dir_all(&target).expect("create directories");
    fs::write(target.join("librustc_interface-abcd.RMETA"), "metadata").expect("write file");
    fs::write(
        target.join("librustc_interface-abcd.rmeta.backup"),
        "metadata",
    )
    .expect("write file");
    fs::create_dir(target.join("librustc_interface-directory.rmeta")).expect("create directory");
    assert!(!toolchain.has_rustc_dev().expect("join worker thread"));
    fs::write(target.join("librustc_interface-abcd.rmeta"), "metadata").expect("write file");
    assert!(toolchain.has_rustc_dev().expect("join worker thread"));
}

#[test]
fn checks_capture_profiles() {
    assert_eq!(
        CaptureProfile::from_capture_options(&serde_json::json!({}))
            .expect("operation should succeed"),
        CaptureProfile::Observe
    );
    assert_eq!(
        CaptureProfile::from_capture_options(&serde_json::json!({"profile":"observe-tsan"}))
            .expect("operation should succeed"),
        CaptureProfile::ObserveTsan
    );
    for profile in [
        serde_json::json!(null),
        serde_json::json!("other"),
        serde_json::json!(true),
    ] {
        assert!(
            CaptureProfile::from_capture_options(&serde_json::json!({"profile":profile})).is_err()
        );
    }
    assert!(CaptureProfile::from_capture_options(&serde_json::json!(true)).is_err());
}

#[test]
fn checks_stdlib_integrity() {
    let directory = tempfile::tempdir().expect("create temp dir");
    for name in STDLIB_CRATES {
        fs::write(
            directory.path().join(format!("lib{name}-0123abcd.rlib")),
            name,
        )
        .expect("write file");
    }
    let manifest =
        create_manifest(directory.path(), "rust", "clang").expect("operation should succeed");
    assert!(verify_manifest(directory.path(), &manifest, "rust", "clang").is_ok());

    fs::write(directory.path().join("libstd-0123abcd.rlib"), "changed").expect("write file");
    assert!(verify_manifest(directory.path(), &manifest, "rust", "clang").is_err());
}

#[test]
fn collects_cargo_stdlib() {
    let directory = tempfile::tempdir().expect("create temp dir");
    let build = directory.path().join("build");
    let destination = directory.path().join("lib");
    fs::create_dir_all(&destination).expect("create directories");
    for name in STDLIB_CRATES {
        let out = build.join(name).join("0123abcd").join("out");
        fs::create_dir_all(&out).expect("create directories");
        fs::write(out.join(format!("lib{name}-0123abcd.rlib")), name).expect("write file");
    }

    collect_built_libraries(&build, &destination).expect("join worker thread");
    assert!(create_manifest(&destination, "rust", "clang").is_ok());
}
