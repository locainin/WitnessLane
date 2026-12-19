// What: Tests observer artifact caching, privacy checks, invalidation, and concurrency (skips non private observer cache, invalidates changed observer sources, companion uses preexecution artifact).
// Why: Verifies the Rust CLI/runtime contract for observer artifact caching, privacy checks, invalidation, and concurrency against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use witnesslane::compile::{Builder, CompilerTools, ObserverArtifacts};
use witnesslane::toolchain::{CaptureProfile, Toolchain};

#[test]
#[ignore = "requires the qualified local compiler observer"]
fn reuses_cached_observer_artifacts() {
    let cache = tempfile::tempdir().expect("create temp dir");
    let cache_dir = cache.path().join("observer");
    let toolchain =
        Toolchain::discover_for(true, CaptureProfile::Observe).expect("resolve toolchain");
    let tools = CompilerTools::discover().expect("discover toolchain");
    let source = "fn main() { let mut n = 3_u32; let p = &raw mut n; unsafe { p.write_volatile(p.read_volatile() + 1); } }
";

    let work_first = tempfile::tempdir().expect("create temp dir");
    let mut first = Builder::with_profile(&toolchain, work_first.path(), CaptureProfile::Observe)
        .with_observer_cache(cache_dir.clone());
    first.stage_helpers().expect("run compiler builder");
    first.helpers(true).expect("operation should succeed");
    std::fs::write(work_first.path().join("source.rs"), source).expect("write file");
    first
        .compiler_target(
            "rust",
            false,
            true,
            &tools,
            &serde_json::json!({"kind":"all"}),
            &serde_json::json!({}),
        )
        .expect("operation should succeed");
    assert!(
        first.commands.iter().any(
            |command| command[0].ends_with("clang++") && !command.iter().any(|arg| arg == "-E")
        ),
        "first build should populate observer.so cache"
    );
    assert!(
        first.commands.iter().any(|command| command
            .iter()
            .any(|arg| arg.ends_with("rust-mutex-sites.rs"))),
        "first build should populate rust-mutex-sites cache"
    );

    let work_second = tempfile::tempdir().expect("create temp dir");
    let mut second = Builder::with_profile(&toolchain, work_second.path(), CaptureProfile::Observe)
        .with_observer_cache(cache_dir.clone());
    second.stage_helpers().expect("run compiler builder");
    second.helpers(true).expect("operation should succeed");
    std::fs::write(work_second.path().join("source.rs"), source).expect("write file");
    second
        .compiler_target(
            "rust",
            false,
            true,
            &tools,
            &serde_json::json!({"kind":"all"}),
            &serde_json::json!({}),
        )
        .expect("operation should succeed");
    assert!(
        !second.commands.iter().any(
            |command| command[0].ends_with("clang++") && !command.iter().any(|arg| arg == "-E")
        ),
        "second build should reuse cached observer.so"
    );
    assert!(
        !second.commands.iter().any(|command| command
            .iter()
            .any(|arg| arg.ends_with("rust-mutex-sites.rs"))),
        "second build should reuse cached rust-mutex-sites"
    );
    assert!(
        second
            .commands
            .iter()
            .any(|command| command[0].ends_with("rust-mutex-sites")
                && command.iter().any(|arg| arg == "llvm-ir")),
        "cached rust-mutex-sites should still run"
    );

    for module in ["rust-mutex-sites-calls.rs", "rust-pthread-custody-hir.rs"] {
        let work = tempfile::tempdir().expect("create temp dir");
        let mut changed = Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe)
            .with_observer_cache(cache_dir.clone());
        changed.stage_helpers().expect("run compiler builder");
        changed.helpers(true).expect("operation should succeed");
        let path = work.path().join(module);
        let contents = std::fs::read_to_string(&path).expect("read file as UTF-8");
        std::fs::write(&path, format!("{contents}\n// cache input change\n")).expect("write file");
        std::fs::write(work.path().join("source.rs"), source).expect("write file");
        changed
            .compiler_target(
                "rust",
                false,
                true,
                &tools,
                &serde_json::json!({"kind":"all"}),
                &serde_json::json!({}),
            )
            .expect("operation should succeed");
        assert!(
            changed.commands.iter().any(|command| command
                .iter()
                .any(|arg| arg.ends_with("rust-mutex-sites.rs"))),
            "changing {module} should rebuild rust-mutex-sites"
        );
    }
}

#[test]
#[ignore = "requires the qualified local compiler observer"]
fn skips_non_private_observer_cache() {
    use std::os::unix::fs::PermissionsExt;

    let cache = tempfile::tempdir().expect("create temp dir");
    let shared = cache.path().join("shared-cache");
    std::fs::create_dir(&shared).expect("create directory");
    std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o755))
        .expect("set permissions");

    let toolchain =
        Toolchain::discover_for(false, CaptureProfile::Observe).expect("resolve toolchain");
    let tools = CompilerTools::discover().expect("discover toolchain");
    let work = tempfile::tempdir().expect("create temp dir");
    let mut builder = Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe)
        .with_observer_cache(shared.clone());
    builder.stage_helpers().expect("run compiler builder");
    builder.helpers(false).expect("operation should succeed");
    std::fs::write(
        work.path().join("source.c"),
        "int main(void) { volatile int n = 1; return n != 1; }\n",
    )
    .expect("write file");
    builder
        .compiler_target(
            "c",
            true,
            false,
            &tools,
            &serde_json::json!({"kind":"all"}),
            &serde_json::json!({}),
        )
        .expect("operation should succeed");
    // Non-private cache directories must not receive built observer plugins
    assert!(
        std::fs::read_dir(&shared)
            .expect("read directory")
            .next()
            .is_none(),
        "shared cache directory should remain empty"
    );
}

#[test]
#[ignore = "requires the qualified local compiler observer"]
fn invalidates_changed_observer_sources() {
    use std::io::Write;

    let cache = tempfile::tempdir().expect("create temp dir");
    let cache_dir = cache.path().join("observer");
    let toolchain =
        Toolchain::discover_for(false, CaptureProfile::Observe).expect("resolve toolchain");
    let tools = CompilerTools::discover().expect("discover toolchain");
    for (changed, expect_build) in [
        (None, true),
        (None, false),
        (Some("threads/rust-mutex.h"), true),
        (Some("pass/context.h"), true),
        (Some("observer-pass.cpp"), true),
    ] {
        let work = tempfile::tempdir().expect("create temp dir");
        let mut builder = Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe)
            .with_observer_cache(cache_dir.clone());
        builder.stage_helpers().expect("run compiler builder");
        if let Some(name) = changed {
            writeln!(
                std::fs::OpenOptions::new()
                    .append(true)
                    .open(work.path().join(name))
                    .expect("open file"),
                "// changed header"
            )
            .expect("join worker thread");
        }
        builder.helpers(false).expect("join worker thread");
        std::fs::write(
            work.path().join("source.c"),
            "int main(void) { return 0; }\n",
        )
        .expect("write file");
        builder
            .compiler_target(
                "c",
                true,
                false,
                &tools,
                &serde_json::json!({"kind":"all"}),
                &serde_json::json!({}),
            )
            .expect("operation should succeed");
        assert_eq!(
            builder.commands.iter().any(|command| {
                command[0].ends_with("clang++") && !command.iter().any(|arg| arg == "-E")
            }),
            expect_build,
            "changed source {changed:?}"
        );
    }
}

#[test]
#[ignore = "requires the qualified local compiler observer"]
fn companion_uses_preexecution_artifact() {
    let cache = tempfile::tempdir().expect("create temp dir");
    let cache_dir = cache.path().join("observer");
    let toolchain =
        Toolchain::discover_for(false, CaptureProfile::Observe).expect("resolve toolchain");
    let tools = CompilerTools::discover().expect("discover toolchain");
    let mut artifacts = ObserverArtifacts::default();
    for round in 0..2 {
        let work = tempfile::tempdir().expect("create temp dir");
        let mut builder = Builder::with_profile(&toolchain, work.path(), CaptureProfile::Observe)
            .with_observer_cache(cache_dir.clone())
            .with_observer_artifacts(&mut artifacts);
        builder.stage_helpers().expect("operation should succeed");
        builder.helpers(false).expect("operation should succeed");
        std::fs::write(
            work.path().join("source.c"),
            "int main(void) { return 0; }\n",
        )
        .expect("write file");
        builder
            .compiler_target(
                "c",
                true,
                false,
                &tools,
                &serde_json::json!({"kind":"all"}),
                &serde_json::json!({}),
            )
            .expect("operation should succeed");
        assert_eq!(
            builder.commands.iter().any(|command| {
                command[0].ends_with("clang++") && !command.iter().any(|arg| arg == "-E")
            }),
            round == 0
        );
        drop(builder);
        if round == 0 {
            artifacts.freeze();
            for entry in std::fs::read_dir(&cache_dir).expect("read directory") {
                let plugin = entry.expect("read directory").path().join("observer.so");
                if plugin.exists() {
                    std::fs::write(plugin, "replaced after native execution").expect("write file");
                }
            }
        }
    }
}
