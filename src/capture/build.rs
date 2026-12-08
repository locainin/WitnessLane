// Runs C preflight, adapts sources, compiles the observed target, and binds build proofs

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::bridge::Bridge;
use crate::compile::{Builder, CompilerTools, ObserverArtifacts};
use crate::toolchain::{CaptureProfile, Toolchain};

use super::Execution;
use super::planning::{helper_result, text};

pub(super) struct CompileRequest<'a> {
    pub(super) bridge: &'a Bridge,
    pub(super) plan: &'a Value,
    pub(super) host: &'a str,
    pub(super) units: (&'a str, &'a str),
    pub(super) source_path: &'a Path,
    pub(super) directory: &'a Path,
    pub(super) profile: CaptureProfile,
    pub(super) toolchain: &'a Toolchain,
    pub(super) observer: &'a CompilerTools,
    pub(super) execution: Execution<'a>,
    pub(super) observer_artifacts: Option<&'a mut ObserverArtifacts>,
}

pub(super) struct CompiledTarget<'a> {
    pub(super) builder: Builder<'a>,
    pub(super) build_tools: Value,
    pub(super) c_preflight: Option<Value>,
    pub(super) prepared: Value,
    pub(super) program: PathBuf,
    pub(super) outputs: Vec<(String, String)>,
}

pub(super) struct VerifiedBuild {
    pub(super) build_tools: Value,
    pub(super) build_tool_versions: Value,
    pub(super) compiler_inventory: Value,
    pub(super) build_link_proof: Option<Value>,
    pub(super) binary_sha256: String,
    pub(super) prelaunch_identity: Option<Value>,
}

fn build_tool_version_digests(
    toolchain: &Toolchain,
    observer: &CompilerTools,
    has_rust: bool,
) -> Value {
    let mut versions = json!({});
    if let Some(line) = toolchain
        .clang_version
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
    {
        versions["clang"] = json!(format!("{:x}", Sha256::digest(line.as_bytes())));
    }
    if has_rust
        && let Some(line) = toolchain
            .rust_version
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
    {
        versions["rustc"] = json!(format!("{:x}", Sha256::digest(line.as_bytes())));
    }
    if let Some(line) = observer.opt_version_line() {
        versions["opt"] = json!(format!("{:x}", Sha256::digest(line.as_bytes())));
    }
    versions
}

fn run_c_preflight(
    builder: &mut Builder<'_>,
    bridge: &Bridge,
    plan: &Value,
    directory: &Path,
    c_unit: &str,
) -> io::Result<Option<Value>> {
    if c_unit.is_empty() {
        return Ok(None);
    }
    fs::write(directory.join("source.c"), c_unit)?;
    let (ast, mut identity) = builder.c_semantic_preflight()?;
    identity["op"] = json!("c-preflight");
    identity["plan"] = plan.clone();
    identity["astBase64"] = json!(ast);
    let receipt = helper_result(bridge.request(&identity)?)?["cPreflight"].clone();
    if receipt.get("filenameComparison") != identity.get("filenameComparison") {
        return Err(io::Error::other(
            "C filename comparison changed during preflight",
        ));
    }
    if serde_json::to_vec(&receipt)?.len() > 64 * 1024 {
        return Err(io::Error::other(
            "C semantic preflight receipt exceeds the size limit",
        ));
    }
    builder.stage_c_naked_receipt(&receipt)?;
    Ok(Some(receipt))
}

pub(super) fn discover_tools(
    has_rust: bool,
    profile: CaptureProfile,
    execution: Execution<'_>,
) -> io::Result<(Toolchain, CompilerTools)> {
    let mut toolchain = Toolchain::discover_for(has_rust, profile)?;
    if has_rust && profile == CaptureProfile::ObserveTsan {
        match execution {
            Execution::Native => toolchain.prepare()?,
            Execution::Isolated(_) => toolchain.use_prepared_sysroot()?,
        }
    }
    let observer = CompilerTools::discover().map_err(|error| {
        io::Error::other(format!(
            "Compiler observation is required for {}: {error}",
            profile.name()
        ))
    })?;
    Ok((toolchain, observer))
}

pub(super) fn compile_target(request: CompileRequest<'_>) -> io::Result<CompiledTarget<'_>> {
    let builder = Builder::with_profile(request.toolchain, request.directory, request.profile)
        .with_source_name(request.source_path)
        .with_linker_auditor(std::env::current_exe()?);
    let builder = match std::env::var_os("WITNESSLANE_RESEARCH_DEBUG_PATHS") {
        None => builder,
        Some(value) if value == "1" => builder.with_research_debug_paths()?,
        Some(_) => return Err(io::Error::other("Invalid research debug path setting")),
    };
    let mut builder = if let Some(artifacts) = request.observer_artifacts {
        builder.with_observer_artifacts(artifacts)
    } else {
        builder
    };
    builder.stage_helpers()?;
    let build_tools = builder.build_tool_digests(!request.units.1.is_empty())?;
    let mut c_preflight = run_c_preflight(
        &mut builder,
        request.bridge,
        request.plan,
        request.directory,
        request.units.0,
    )?;
    let mut prepare_request = json!({"op":"prepare", "plan":request.plan, "mode":"compiler"});
    if let Some(receipt) = &c_preflight {
        prepare_request["cPreflight"] = receipt.clone();
    }
    let prepared = helper_result(request.bridge.request(&prepare_request)?)?;
    if matches!(request.execution, Execution::Native) {
        eprintln!("Compiling the selected source...");
    }
    if let Some(reason) = prepared["probeDiagnostic"].as_str() {
        return Err(io::Error::other(format!(
            "Compiler observation is unavailable: {reason}"
        )));
    }
    builder.verify_c_preflight(true)?;
    builder.helpers(!request.units.1.is_empty())?;
    for (language, extension) in [("c", "c"), ("rust", "rs")] {
        let contents = text(&prepared, &["adapted", "source", language])?;
        if !contents.is_empty() {
            fs::write(
                request.directory.join(format!("source.{extension}")),
                contents,
            )?;
        }
    }
    if let Some(receipt) = &mut c_preflight {
        let adapted = text(&prepared, &["adapted", "source", "c"])?;
        if let Some(comparison) = builder.c_adapted_filename_comparison(adapted, receipt)? {
            let mut enriched = receipt.clone();
            enriched["filenameComparison"]["adapted"] = serde_json::to_value(comparison)?;
            if serde_json::to_vec(&enriched)?.len() <= 64 * 1024 {
                *receipt = enriched;
            }
        }
    }
    let (program, outputs) = builder.compiler_target(
        request.host,
        !request.units.0.is_empty(),
        !request.units.1.is_empty(),
        request.observer,
        &prepared["compilerFocus"],
        &prepared["adapted"],
    )?;
    Ok(CompiledTarget {
        builder,
        build_tools,
        c_preflight,
        prepared,
        program,
        outputs,
    })
}

fn compute_prelaunch_identity(program: &Path, run_id: &str, binary_sha256: &str) -> Option<Value> {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        crate::prelaunch::interpreter_identity(program)
            .ok()
            .map(|identity| {
                let interpreter = match identity {
                    Some(identity) => json!({
                        "kind": "dynamic",
                        "sha256": identity.sha256,
                        "buildId": identity.build_id,
                        "profileSha256": crate::prelaunch::trusted_interpreter(&identity)
                            .then(crate::prelaunch::profile_sha256),
                    }),
                    None => json!({"kind": "static"}),
                };
                json!({
                    "version": 1,
                    "runId": run_id,
                    "executableSha256": binary_sha256,
                    "interpreter": interpreter,
                    "complete": false,
                })
            })
    }
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
    {
        let _ = (program, run_id, binary_sha256);
        None
    }
}

pub(super) struct VerifyRequest<'a> {
    pub(super) bridge: &'a Bridge,
    pub(super) plan: &'a Value,
    pub(super) run_id: &'a str,
    pub(super) has_rust: bool,
    pub(super) toolchain: &'a Toolchain,
    pub(super) observer: &'a CompilerTools,
    pub(super) builder: &'a Builder<'a>,
    pub(super) build_tools: Value,
    pub(super) c_preflight: Option<&'a Value>,
    pub(super) program: &'a Path,
    pub(super) outputs: Vec<(String, String)>,
}

pub(super) fn verify_and_plan(request: VerifyRequest<'_>) -> io::Result<VerifiedBuild> {
    let mut build_tools = request.build_tools;
    if request.builder.build_tool_digests(request.has_rust)? != build_tools {
        return Err(io::Error::other(
            "Compiler changed during the capture build",
        ));
    }
    if let Some(observer_tools) = request
        .builder
        .observer_tool_identities()
        .and_then(Value::as_object)
    {
        for (role, hash) in observer_tools {
            build_tools[role] = hash.clone();
        }
    }
    // Record the same bounded banners checked during tool discovery
    let build_tool_versions =
        build_tool_version_digests(request.toolchain, request.observer, request.has_rust);
    let mixed = request
        .builder
        .mixed_compiler_units()
        .map(|units| {
            Ok::<_, serde_json::Error>((
                serde_json::to_value(units.c)?,
                serde_json::to_value(units.rust)?,
            ))
        })
        .transpose()?;
    if let Some(rust) = &request.builder.compiler_units().rust {
        let rust = serde_json::to_value(rust)?;
        if let Some(driver) = rust.get("driverSha256") {
            build_tools["rustDriver"] = driver.clone();
        }
    }
    let outputs: Vec<Value> = request
        .outputs
        .into_iter()
        .map(|(language, output_text)| {
            let mut output = json!({"language": language, "text": output_text});
            if let Some((c, rust)) = &mixed {
                let (local, peer) = if language == "c" {
                    (c, rust)
                } else {
                    (rust, c)
                };
                let mut identity = local.clone();
                identity["peer"] = peer.clone();
                output["identity"] = identity;
            }
            output
        })
        .collect();
    let mut plan_request = json!({"op": "compiler-plan", "plan": request.plan, "outputs": outputs});
    if mixed.is_some() || !request.builder.runtime_effects_outputs().is_empty() {
        plan_request["buildTools"] = build_tools.clone();
    }
    if !request.builder.runtime_effects_outputs().is_empty() {
        plan_request["runtimeOutputs"] =
            serde_json::to_value(request.builder.runtime_effects_outputs())?;
        plan_request["buildAuxiliaryUnits"] =
            serde_json::to_value(request.builder.auxiliary_units())?;
    }
    if let Some(audit) = request.builder.linker_audit_claim(request.program) {
        build_tools["linker"] = audit["linkerSha256"].clone();
        build_tools["linkerWrapper"] = audit["wrapperSha256"].clone();
        plan_request["buildTools"] = build_tools.clone();
        plan_request["linkerAudit"] = audit;
    }
    if let Some(receipt) = request.c_preflight {
        plan_request["cPreflight"] = receipt.clone();
    }
    let mapped = helper_result(request.bridge.request(&plan_request)?)?;
    let compiler_inventory = mapped["compilerInventory"].clone();
    let build_link_proof = mapped.get("buildLinkProof").cloned();
    // Hash the selected executable before the target starts
    let mut digest = Sha256::new();
    io::copy(&mut fs::File::open(request.program)?, &mut digest)?;
    let binary_sha256 = format!("{:x}", digest.finalize());
    let prelaunch_identity =
        compute_prelaunch_identity(request.program, request.run_id, &binary_sha256);
    Ok(VerifiedBuild {
        build_tools,
        build_tool_versions,
        compiler_inventory,
        build_link_proof,
        binary_sha256,
        prelaunch_identity,
    })
}
