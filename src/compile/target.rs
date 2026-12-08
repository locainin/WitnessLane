// Orchestrates LLVM observer instrumentation, verification, and linking of target executables
// Tracks unit and tool digests across observation to fail closed on mid-build drift

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::c_preflight;
use super::ir::ObserveContext;
pub use super::ir::{CompilerUnits, MixedCompilerUnits};
use super::process_provider;
use super::{Builder, CompilerTools};

const WRAP_SYMBOLS: &[&str] = &[
    "pthread_create",
    "pthread_join",
    "pthread_detach",
    "pthread_mutex_init",
    "pthread_mutex_lock",
    "pthread_mutex_trylock",
    "pthread_mutex_unlock",
    "pthread_mutex_destroy",
    "malloc",
    "calloc",
    "realloc",
    "free",
];

const LAUNCHER_GLOBAL_ALLOC: &str = concat!(
    "struct __WitnessLaneGlobalAlloc;\n",
    "unsafe extern \"C\" {\n",
    "    fn __wl_rust_untracked_alloc_sized(address: u64, size: u64);\n",
    "    fn __wl_rust_untracked_dealloc(address: u64);\n",
    "    fn __wl_rust_alloc_guard_enter();\n",
    "    fn __wl_rust_alloc_guard_leave();\n",
    "    fn __wl_rust_quarantine_dealloc(address: u64, size: u64) -> i32;\n",
    "}\n",
    "unsafe impl std::alloc::GlobalAlloc for __WitnessLaneGlobalAlloc {\n",
    "    unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {\n",
    "        // SAFETY: enters/leaves the thread-local observer reentrancy guard around System.alloc\n",
    "        unsafe { __wl_rust_alloc_guard_enter(); }\n",
    "        let ptr = unsafe { std::alloc::System.alloc(layout) };\n",
    "        unsafe { __wl_rust_alloc_guard_leave(); }\n",
    "        if !ptr.is_null() { unsafe { __wl_rust_untracked_alloc_sized(ptr.addr() as u64, layout.size() as u64); } }\n",
    "        ptr\n",
    "    }\n",
    "    unsafe fn alloc_zeroed(&self, layout: std::alloc::Layout) -> *mut u8 {\n",
    "        // SAFETY: enters/leaves the thread-local observer reentrancy guard around System.alloc_zeroed\n",
    "        unsafe { __wl_rust_alloc_guard_enter(); }\n",
    "        let ptr = unsafe { std::alloc::System.alloc_zeroed(layout) };\n",
    "        unsafe { __wl_rust_alloc_guard_leave(); }\n",
    "        if !ptr.is_null() { unsafe { __wl_rust_untracked_alloc_sized(ptr.addr() as u64, layout.size() as u64); } }\n",
    "        ptr\n",
    "    }\n",
    "    unsafe fn realloc(&self, ptr: *mut u8, layout: std::alloc::Layout, new_size: usize) -> *mut u8 {\n",
    "        // SAFETY: forwards caller-guaranteed layout/ptr to System.realloc; only retire ptr on success\n",
    "        unsafe { __wl_rust_alloc_guard_enter(); }\n",
    "        let next = unsafe { std::alloc::System.realloc(ptr, layout, new_size) };\n",
    "        unsafe { __wl_rust_alloc_guard_leave(); }\n",
    "        if !next.is_null() {\n",
    "            if !ptr.is_null() && next != ptr {\n",
    "                unsafe { __wl_rust_untracked_dealloc(ptr.addr() as u64); }\n",
    "            }\n",
    "            unsafe { __wl_rust_untracked_alloc_sized(next.addr() as u64, new_size as u64); }\n",
    "        }\n",
    "        next\n",
    "    }\n",
    "    unsafe fn dealloc(&self, ptr: *mut u8, layout: std::alloc::Layout) {\n",
    "        // SAFETY: quarantined allocations remain unfreed until evicted via libc free\n",
    "        if !ptr.is_null() {\n",
    "            if unsafe { __wl_rust_quarantine_dealloc(ptr.addr() as u64, layout.size() as u64) } != 0 {\n",
    "                return;\n",
    "            }\n",
    "        }\n",
    "        unsafe { __wl_rust_alloc_guard_enter(); }\n",
    "        unsafe { std::alloc::System.dealloc(ptr, layout) };\n",
    "        unsafe { __wl_rust_alloc_guard_leave(); }\n",
    "    }\n",
    "}\n",
    "#[global_allocator]\n",
    "static __WITNESSLANE_GLOBAL_ALLOC: __WitnessLaneGlobalAlloc = __WitnessLaneGlobalAlloc;\n",
);

fn observer_tool_digests(
    tools: &CompilerTools,
    plugin_path: &Path,
    bridge_object: &Path,
) -> io::Result<Value> {
    Ok(serde_json::json!({
        "opt": c_preflight::file_digest(&tools.opt, c_preflight::MAX_COMPILER_BYTES)?.0,
        "observerPlugin": c_preflight::file_digest(plugin_path, c_preflight::MAX_COMPILER_BYTES)?.0,
        "bridgeObject": c_preflight::file_digest(bridge_object, 8 * 1024 * 1024)?.0,
    }))
}

impl Builder<'_> {
    pub(crate) const fn compiler_units(&self) -> &CompilerUnits {
        &self.compiler_units
    }

    pub(crate) fn mixed_compiler_units(&self) -> Option<MixedCompilerUnits<'_>> {
        match (&self.compiler_units.c, &self.compiler_units.rust) {
            (Some(c), Some(rust)) if self.profile == crate::toolchain::CaptureProfile::Observe => {
                Some(MixedCompilerUnits { c, rust })
            }
            _ => None,
        }
    }

    pub(crate) const fn observer_tool_identities(&self) -> Option<&Value> {
        self.observer_tool_identities.as_ref()
    }

    pub(crate) fn linker_audit_claim(&self, output: &Path) -> Option<Value> {
        self.link_audit.as_ref().map(|audit| audit.claim(output))
    }

    fn observe_and_compile_unit(
        &mut self,
        language: &str,
        ctx: &ObserveContext<'_>,
    ) -> io::Result<(String, String)> {
        let clang = self.toolchain.clang.clone();
        let source = self.path(if language == "c" {
            "source.c"
        } else {
            "source.rs"
        });
        let input = self.path(&format!("{language}.ll"));
        let transformed = self.path(&format!("{language}.observed.ll"));
        let object = self.path(&format!("{language}.o"));
        let inventory = self.path(&format!("{language}.inventory"));
        let (environment, pipeline) = self.unit_observer_env(language, &source, &inventory, ctx)?;
        self.invoke_env(
            &ctx.tools.opt,
            vec![
                "-load-pass-plugin".into(),
                ctx.plugin_path.to_string_lossy().into_owned(),
                pipeline.into(),
                "-verify-each".into(),
                "-S".into(),
                input,
                "-o".into(),
                transformed.clone(),
            ],
            &environment,
        )?;
        if language == "c" {
            self.verify_c_preflight(false)?;
        }
        let bytes = crate::private::read_bounded_regular(Path::new(&inventory), 2_097_152)?;
        let inventory_text = String::from_utf8(bytes).map_err(io::Error::other)?;
        if ctx.mixed {
            // Both receipts are checked together once the peer pass finishes
        } else if language == "c" {
            let source_digest = ctx
                .c_source_sha256
                .ok_or_else(|| io::Error::other("C source identity is missing"))?;
            let count = process_provider::validate(&inventory_text, source_digest)?;
            if ctx.has_rust && count != 0 {
                return Err(io::Error::other(
                    "Mixed process provider effects are not analyzed",
                ));
            }
        } else if inventory_text
            .lines()
            .any(|line| line.starts_with("WL_PROCESS_PROVIDER_"))
        {
            return Err(io::Error::other("Unexpected Rust process provider receipt"));
        }
        self.invoke(
            &clang,
            vec![
                "-c".into(),
                "-x".into(),
                "ir".into(),
                transformed,
                "-o".into(),
                object,
            ],
        )?;
        if language == "c" {
            self.verify_c_preflight(false)?;
        }
        Ok((language.to_owned(), inventory_text))
    }

    fn verify_compiler_inputs(
        &self,
        compiler_units: &CompilerUnits,
        rust_mutex_driver: Option<&(PathBuf, String)>,
    ) -> io::Result<()> {
        for (name, unit, compiler) in [
            ("c", compiler_units.c.as_ref(), &self.toolchain.clang),
            ("rust", compiler_units.rust.as_ref(), &self.toolchain.rustc),
        ] {
            if let Some(unit) = unit {
                let source =
                    self.directory
                        .join(if name == "c" { "source.c" } else { "source.rs" });
                if c_preflight::file_digest(&source, 2_097_152)?.0 != unit.source
                    || c_preflight::file_digest(
                        &self.directory.join(format!("{name}.ll")),
                        8 * 1024 * 1024,
                    )?
                    .0 != unit.ir
                    || c_preflight::file_digest(compiler, c_preflight::MAX_COMPILER_BYTES)?.0
                        != unit.compiler
                {
                    return Err(io::Error::other(
                        "Compiler input changed during observation",
                    ));
                }
            }
        }
        if let Some((driver, _)) = rust_mutex_driver
            && Some(c_preflight::file_digest(driver, c_preflight::MAX_COMPILER_BYTES)?.0)
                != compiler_units
                    .rust
                    .as_ref()
                    .and_then(|unit| unit.driver.clone())
        {
            return Err(io::Error::other(
                "Compiler driver changed during observation",
            ));
        }
        Ok(())
    }

    fn link_rust_target(
        &mut self,
        objects: &[String],
        metadata: Option<PathBuf>,
        audit: Option<&super::link_audit::LinkAuditSession>,
        output: &Path,
    ) -> io::Result<()> {
        let rustc = self.toolchain.rustc.clone();
        let launcher = self.directory.join("observer-launcher.rs");
        let launcher_alloc = if metadata.is_none() {
            LAUNCHER_GLOBAL_ALLOC
        } else {
            ""
        };
        fs::write(
            &launcher,
            format!(
                "#![no_main]\nextern crate witness_runtime;\n{}{}",
                if metadata.is_some() {
                    "extern crate witness_compiler;\n"
                } else {
                    ""
                },
                launcher_alloc
            ),
        )?;
        let mut args = self.rust_flags();
        args.extend([
            "-C".into(),
            "opt-level=0".into(),
            "--extern".into(),
            format!("witness_runtime={}", self.path("libwitness_runtime.rlib")),
        ]);
        if let Some(metadata) = metadata {
            args.extend([
                "--extern".into(),
                format!("witness_compiler={}", metadata.display()),
            ]);
        }
        args.push(launcher.to_string_lossy().into_owned());
        // Keep recorder setup ahead of authored preinitializers, and place authored and
        // runtime objects ahead of libstd/libgcc archives so GNU ld resolves our __wrap_* symbols first
        args.push(format!("-Zpre-link-arg={}", self.path("transport.o")));
        for object in objects {
            args.push(format!("-Zpre-link-arg={object}"));
        }
        args.extend([
            format!("-Clink-arg={}", self.path("libwitness_runtime.rlib")),
            "-Clink-arg=-pthread".into(),
            "-o".into(),
            output.to_string_lossy().into_owned(),
        ]);
        if self.profile == crate::toolchain::CaptureProfile::ObserveTsan {
            args.push("-Clink-arg=-fsanitize=thread".into());
        } else {
            for sym in WRAP_SYMBOLS {
                args.push(format!("-Clink-arg=-Wl,--wrap={sym}"));
            }
        }
        self.invoke_link(&rustc, args, true, audit, "-Clink-arg=-fuse-ld=")
    }

    fn link_c_target(
        &mut self,
        objects: Vec<String>,
        audit: Option<&super::link_audit::LinkAuditSession>,
        output: &Path,
    ) -> io::Result<()> {
        let clang = self.toolchain.clang.clone();
        let mut args = vec![self.path("transport.o")];
        args.extend(objects);
        args.extend([
            "-pthread".into(),
            "-o".into(),
            output.to_string_lossy().into_owned(),
        ]);
        if self.profile == crate::toolchain::CaptureProfile::ObserveTsan {
            args.push("-fsanitize=thread".into());
        } else {
            for sym in WRAP_SYMBOLS {
                args.push(format!("-Wl,--wrap={sym}"));
            }
        }
        self.invoke_link(&clang, args, false, audit, "-fuse-ld=")
    }

    fn invoke_link(
        &mut self,
        program: &Path,
        mut args: Vec<String>,
        rust: bool,
        audit: Option<&super::link_audit::LinkAuditSession>,
        linker_flag_prefix: &str,
    ) -> io::Result<()> {
        if let Some(audit) = audit {
            args.push(format!("{linker_flag_prefix}{}", audit.wrapper().display()));
            self.launch_link = Some(super::launch_link::Recipe {
                program: program.to_path_buf(),
                args: args.clone(),
                rust,
                audited: true,
            });
            self.invoke_env(program, args, &audit.environment())?;
        } else {
            self.launch_link = Some(super::launch_link::Recipe {
                program: program.to_path_buf(),
                args: args.clone(),
                rust,
                audited: false,
            });
            self.invoke(program, args)?;
        }
        Ok(())
    }

    fn link_compiler_target(
        &mut self,
        has_c: bool,
        has_rust: bool,
        metadata: Option<PathBuf>,
        audit: Option<&super::link_audit::LinkAuditSession>,
        output: &Path,
    ) -> io::Result<()> {
        let mut objects = Vec::new();
        if has_c {
            objects.push(self.path("c.o"));
        }
        if has_rust {
            objects.push(self.path("rust.o"));
        }
        for name in [
            "recorder.o",
            "witness-events.o",
            "locks.o",
            "lock-threads.o",
            "lock-barriers.o",
            "observer-bridge.o",
        ] {
            objects.push(self.path(name));
        }
        if has_rust {
            self.link_rust_target(&objects, metadata, audit, output)
        } else {
            self.link_c_target(objects, audit, output)
        }
    }

    fn prepare_link_inputs(
        &mut self,
        crate_name: &str,
        outputs: &[(String, String)],
    ) -> io::Result<(Option<PathBuf>, Option<super::link_audit::LinkAuditSession>)> {
        let metadata = if outputs.iter().any(|(language, text)| {
            language == "rust" && text.lines().any(|line| line == "WL_RUST_GLOBAL_ALLOCATOR")
        }) {
            Some(self.allocator_metadata(crate_name)?)
        } else {
            None
        };
        let has_peer = outputs.iter().any(|(_, text)| {
            text.lines()
                .any(|line| line.starts_with("WL_PROCESS_PEER_OBLIGATION "))
        });
        let audit = if has_peer {
            let executable = self
                .linker_auditor
                .as_deref()
                .ok_or_else(|| io::Error::other("Mixed peer linker audit is required"))?;
            Some(super::link_audit::LinkAuditSession::new(
                self.directory,
                executable,
            )?)
        } else {
            None
        };
        Ok((metadata, audit))
    }

    /// Builds the instrumented observer executable for the selected source units.
    ///
    /// # Errors
    ///
    /// Returns an error if plugin compilation, IR emission, observer verification, or linking fails.
    pub fn compiler_target(
        &mut self,
        host: &str,
        has_c: bool,
        has_rust: bool,
        tools: &CompilerTools,
        focus: &Value,
        adapted: &Value,
    ) -> io::Result<(PathBuf, Vec<(String, String)>)> {
        self.compiler_units = CompilerUnits::default();
        self.observer_tool_identities = None;
        self.link_audit = None;
        self.launch_link = None;
        self.runtime_effects_outputs.clear();
        // Peer IR proofs still compare real paths and cannot use logical paths yet
        if self.research_debug_paths && has_c && has_rust {
            return Err(io::Error::other(
                "mixed research debug paths are not supported",
            ));
        }
        let crate_name = if has_rust {
            self.rust_crate_name(host)?
        } else {
            String::new()
        };
        let plugin_path = self.build_observer_plugin(tools)?;
        self.build_native_auxiliary(
            "observer-bridge",
            "observer-bridge.c",
            "observer-bridge.ll",
            "observer-bridge.o",
        )?;
        let bridge_object = self.directory.join("observer-bridge.o");
        let observer_before = observer_tool_digests(tools, &plugin_path, &bridge_object)?;
        let rust_mutex_driver = if has_rust {
            self.rust_mutex_driver()?
        } else {
            None
        };
        let mixed = has_c && has_rust && self.profile == crate::toolchain::CaptureProfile::Observe;
        // Prepare both original units before either pass examines the peer
        let compiler_units = self.emit_original_ir(
            host,
            has_c,
            has_rust,
            &crate_name,
            rust_mutex_driver.as_ref(),
        )?;
        let mixed_units = match (&compiler_units.c, &compiler_units.rust) {
            (Some(c), Some(rust)) if mixed => Some(MixedCompilerUnits { c, rust }),
            _ => None,
        };
        let ctx = ObserveContext {
            host,
            has_c,
            has_rust,
            mixed,
            focus,
            adapted,
            tools,
            plugin_path: &plugin_path,
            rust_mutex_driver: rust_mutex_driver.as_ref(),
            mixed_units: mixed_units.as_ref(),
            c_source_sha256: compiler_units.c.as_ref().map(|unit| unit.source.as_str()),
        };
        let mut outputs = Vec::new();
        for (language, enabled) in [("c", has_c), ("rust", has_rust)] {
            if enabled {
                outputs.push(self.observe_and_compile_unit(language, &ctx)?);
            }
        }
        self.verify_compiler_inputs(&compiler_units, rust_mutex_driver.as_ref())?;
        if let Some(units) = &mixed_units {
            process_provider::validate_mixed(&outputs, [&units.c.source, &units.rust.source])?;
        }
        let (metadata, audit) = self.prepare_link_inputs(&crate_name, &outputs)?;
        self.verify_auxiliary()?;
        if self.profile == crate::toolchain::CaptureProfile::Observe {
            self.collect_runtime_effects(&tools.opt, &plugin_path)?;
        }
        self.verify_c_preflight(false)?;
        let output = self.directory.join("compiler-target");
        self.link_compiler_target(has_c, has_rust, metadata, audit.as_ref(), &output)?;
        self.verify_c_preflight(false)?;
        self.verify_auxiliary()?;
        if observer_tool_digests(tools, &plugin_path, &bridge_object)? != observer_before {
            return Err(io::Error::other(
                "Compiler observer input changed during the build",
            ));
        }
        self.compiler_units = compiler_units;
        self.observer_tool_identities = Some(observer_before);
        self.link_audit = audit;
        Ok((output, outputs))
    }
}
