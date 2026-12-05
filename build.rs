// Builds the standalone parser helper and replay viewer
// Bundles the local TypeScript entry points with pinned dependencies
// Tracks source inputs so Cargo rebuilds the embedded assets

use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use sha2::{Digest, Sha256};

#[path = "src/compile/embedded_assets.rs"]
mod embedded_assets;

fn collect_build_inputs(root: &Path, path: &Path, hashes: &mut Vec<(String, String)>) {
    let info = fs::symlink_metadata(path).expect("Build input is required");
    assert!(
        !info.file_type().is_symlink(),
        "Build inputs cannot be links"
    );
    if info.is_dir() {
        for entry in fs::read_dir(path).expect("Build input directory is required") {
            collect_build_inputs(
                root,
                &entry.expect("Build input is required").path(),
                hashes,
            );
        }
    } else {
        assert!(info.is_file(), "Build input must be a regular file");
        let name = path
            .strip_prefix(root)
            .expect("Build input must be under its root");
        let bytes = fs::read(path).expect("Build input is required");
        hashes.push((
            name.to_string_lossy().into_owned(),
            format!("{:x}", Sha256::digest(bytes)),
        ));
    }
}

fn check_build_inputs() {
    let root = PathBuf::from("vendor/build-inputs");
    let manifest =
        fs::read_to_string(root.join("SHA256SUMS")).expect("Build input identities are required");
    let mut hashes = Vec::new();
    for name in ["web-tree-sitter", "zod"] {
        collect_build_inputs(&root, &root.join(name), &mut hashes);
    }
    hashes.sort_unstable();
    let mut actual = String::new();
    for (name, hash) in hashes {
        writeln!(actual, "{hash}  {name}").expect("Writing to a String cannot fail");
    }
    assert_eq!(manifest, actual, "Build inputs changed");
}

fn track_build_inputs() {
    const INPUTS: &[&str] = &[
        "tools/standalone",
        "tools/capture",
        "tools/build-styles.ts",
        "src/core",
        "src/server/resources",
        "src/server/parsers",
        "src/web",
        "vendor/tree-sitter",
        "vendor/build-inputs",
        "native/recorder",
        "native/loader-audit/observer.c",
        "native/rust-runtime",
        "native/generic",
        "bun.lock",
        "tsconfig.build.json",
    ];
    for path in INPUTS {
        println!("cargo:rerun-if-changed={path}");
    }
}

fn build_loader_auditor(output: &Path) {
    let status = Command::new("clang")
        .args([
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-O2",
            "-fPIC",
            "-shared",
            "-nostdlib",
            "-fno-stack-protector",
            "-DWL_LOADER_AUDIT_FD=198",
            "-DWL_AUDIT_CONTROL_FD=197",
            "native/loader-audit/observer.c",
            "-Wl,-z,defs",
            "-Wl,-z,relro,-z,now",
            "-Wl,--build-id=none",
            "-o",
        ])
        .arg(output.join("wl-loader-audit.so"))
        .status()
        .expect("Building the loader auditor needs Clang");
    assert!(status.success(), "Could not build the loader auditor");
}

fn build_bridge(output: &Path) {
    // Bundle the maintained parser and normalizer into a standalone helper at build time
    let status = Command::new("bun")
        .args([
            "--no-install",
            "--tsconfig-override=tsconfig.build.json",
            "build",
            "--compile",
            "--no-compile-autoload-dotenv",
            "--no-compile-autoload-bunfig",
            "--asset",
            "./vendor/tree-sitter",
            "--asset",
            "./vendor/build-inputs/web-tree-sitter/web-tree-sitter.wasm",
            "./tools/standalone/main.ts",
            "--outfile",
        ])
        .arg(output.join("wl-bridge"))
        .status()
        .expect("Building from source needs Bun and the pinned project dependencies");
    assert!(
        status.success(),
        "Could not build the standalone parser helper"
    );
}

fn build_styles(output: &Path) {
    // The offline viewer and its worker are packaged as separate script assets
    let styles = Command::new("bun")
        .args(["--no-install", "tools/build-styles.ts"])
        .output()
        .expect("Building the viewer stylesheet needs Bun");
    assert!(
        styles.status.success(),
        "Could not assemble viewer stylesheet: {}",
        String::from_utf8_lossy(&styles.stderr)
    );
    fs::write(output.join("styles.css"), styles.stdout).expect("Could not write viewer stylesheet");
}

fn build_viewer_scripts(output: &Path) {
    for (entry, name) in [
        ("src/web/main.ts", "viewer.js"),
        ("src/web/review/analysis-worker.ts", "analysis-worker.js"),
    ] {
        let status = Command::new("bun")
            .args([
                "--no-install",
                "--tsconfig-override=tsconfig.build.json",
                "build",
                "--target=browser",
                "--format=iife",
                "--minify",
                entry,
                "--outfile",
            ])
            .arg(output.join(name))
            .status()
            .expect("Building the viewer needs Bun");
        assert!(status.success(), "Could not build {entry}");
    }
}

fn main() {
    track_build_inputs();
    check_build_inputs();
    let output = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo supplies OUT_DIR"));
    let assets = Path::new("src/compile/assets.tsv");
    println!("cargo:rerun-if-changed={}", assets.display());
    embedded_assets::generate(assets, &output.join("embedded-assets.rs"))
        .expect("Could not generate embedded assets");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux")
        && env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64")
    {
        build_loader_auditor(&output);
    }
    build_bridge(&output);
    build_styles(&output);
    build_viewer_scripts(&output);
}
