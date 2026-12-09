// What: Checks embedded asset manifest validation and verifies recorded observer pass snapshots have no unexpanded local includes.
// Why: Ensures malformed asset inventories fail closed and embedded observer sources are self-contained.
// Expected: Invalid/missing/oversized manifests fail closed; local includes are expanded before embedding.

use std::path::Path;

use witnesslane::compile::compiler_pass_snapshot;

#[path = "../../../src/compile/embedded_assets.rs"]
mod embedded_assets;

fn local_includes(snapshot: &str) -> Vec<&str> {
    let observer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tools/capture/llvm-observer");
    snapshot
        .lines()
        .filter_map(|line| {
            let directive = line.trim_start().strip_prefix('#')?.trim_start();
            let argument = directive.strip_prefix("include")?.trim_start();
            if let Some(quoted) = argument.strip_prefix('"') {
                let name = quoted.split_once('"')?.0;
                return (!name.starts_with("llvm/") || observer.join(name).is_file())
                    .then_some(name);
            }
            let name = argument.strip_prefix('<')?.split_once('>')?.0;
            observer.join(name).is_file().then_some(name)
        })
        .collect()
}

#[test]
fn rejects_invalid_asset_lists() {
    let work = tempfile::tempdir().expect("create temp dir");
    let manifest = work.path().join("assets.tsv");
    let output = work.path().join("assets.rs");
    for value in [
        "",
        "helper.c\tassets/helper.c",
        "helper.c assets/helper.c\n",
        "helper.c\tassets/helper.c\nhelper.c\tassets/helper.c\n",
        "../helper.c\tassets/helper.c\n",
        "helper.c\t../assets/helper.c\n",
        "helper.c\t/assets/helper.c\n",
        "helper.c\tassets/./helper.c\n",
        "helper.c\tassets/helper.c\textra\n",
        "helper.c\tassets/helper.c\n\n",
        "helper.c\tassets/helper.c\r\n",
        "é.c\tassets/helper.c\n",
    ] {
        std::fs::write(&manifest, value).expect("write file");
        assert!(
            embedded_assets::generate(&manifest, &output).is_err(),
            "{value:?}"
        );
        assert!(!output.exists());
    }
}

#[test]
fn rejects_oversized_asset_list() {
    let work = tempfile::tempdir().expect("create temp dir");
    let manifest = work.path().join("assets.tsv");
    std::fs::write(
        &manifest,
        format!("{}\tassets/helper.c\n", "a".repeat(1024 * 1024)),
    )
    .expect("write file");
    assert!(embedded_assets::generate(&manifest, &work.path().join("assets.rs")).is_err());
}

#[test]
fn rejects_missing_asset_list() {
    let work = tempfile::tempdir().expect("create temp dir");
    assert!(
        embedded_assets::generate(
            &work.path().join("missing.tsv"),
            &work.path().join("assets.rs")
        )
        .is_err()
    );
}

#[test]
fn rejects_unexpanded_local_includes() {
    let text = "#include <vector>\n#include \"llvm/IR/Module.h\"\n  # include \"new.h\"\n#include <threads/rust-mutex.h>\n";
    assert_eq!(local_includes(text), vec!["new.h", "threads/rust-mutex.h"]);
}

#[test]
fn snapshot_has_no_local_includes() {
    let snapshot = compiler_pass_snapshot().expect("operation should succeed");
    let unresolved = local_includes(&snapshot);
    assert!(
        unresolved.is_empty(),
        "Unexpanded observer includes: {unresolved:?}"
    );
}
