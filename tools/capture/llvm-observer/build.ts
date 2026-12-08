// Builds units with the compiler observation pass
// Applies selected focus and collects the compiler inventory
// Links the target with the selected observation profile

import { readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { CompilerInventory } from "../../../src/core/capture/compiler-inventory";
import { BuildFailure, buildCommand, type BuildContext } from "../build/command";
import { readBoundedFile } from "../files";
import { appendCompilerInventory, compilerInventory } from "./inventory";
import type { CompilerFocus } from "./focus";
import type { GenericResult } from "../generic/model";
import { sha256 } from "../../../src/core/trace";
import { PROCESS_PROVIDER_PROFILE_SHA256 } from "../../../src/core/capture/process-provider-obligation";
import { digestCaptureFile, readCaptureBytes } from "../files";
import { mixedProcessProviders, type MixedUnitIdentity } from "./mixed-process-provider";
import { buildRuntimeHelpers, runtimeEffects, type BuildAuxiliaryUnit } from "./runtime";
import { createLinkerAudit } from "../linker/audit";
import { verifyPeerBindings } from "../linker/peer-binding";
import { PeerLinkProofSchema, type PeerLinkProof } from "../../../src/core/recording/peer-link-proof";

interface CompilerTools {
  clang: string;
  rustc: string;
  sysroot: string;
  opt: string;
  plugin?: string;
  llvmConfig?: string;
  cxx?: string;
  rustMutexDriver?: string;
  compilerSysroot?: string;
  profile?: "observe" | "observe-tsan";
  beforeCCompile?: () => Promise<void>;
  cPreflightEnv?: Record<string, string>;
  processSummary?: { path: string; sha256: string };
  linkerAudit?: { wrapper: string; linker: string };
}
interface SourceUnits { c: boolean; rust: boolean }

interface RustMutexDriver { readonly executable: string; readonly libraryPath: string }
const rustTarget = "x86_64-unknown-linux-gnu";

// The same source and preprocessing flags are used for semantic preflight
export function cCompilerInvocation(clang: string, scratch: string, profile: "observe" | "observe-tsan"): string[] {
  return [clang, "-std=c11", "-g", "-O0", "-pthread", ...(profile === "observe-tsan" ? ["-fsanitize=thread"] : []),
    "-fno-omit-frame-pointer", "-Xclang", "-disable-llvm-passes", "-I", scratch, join(scratch, "source.c")];
}

async function rustMutexDriver(context: BuildContext, tools: CompilerTools): Promise<RustMutexDriver | null> {
  const root = tools.compilerSysroot ?? dirname(dirname(tools.rustc));
  const libraryPath = [join(root, "lib"), join(root, "lib/rustlib", rustTarget, "lib"), context.env["LD_LIBRARY_PATH"]]
    .filter(Boolean).join(":");
  if (tools.rustMutexDriver) return { executable: tools.rustMutexDriver, libraryPath };
  // A worker ships the prebuilt resolver, not compiler development metadata
  if (context.guest) return null;
  let entries: string[];
  try { entries = await readdir(join(root, "lib/rustlib", rustTarget, "lib")); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!entries.some((name) => /^librustc_interface-[a-f0-9]+\.rmeta$/.test(name))) return null;
  const version = await buildCommand(context, [tools.rustc, "--version", "--verbose"]);
  if (!version.stdout.split("\n").includes("commit-hash: ad3d0bc141a02cf446e384136d250a1f6950fed5")) {
    throw new Error("Rust mutex observation requires the pinned compiler nightly");
  }
  const executable = join(context.scratch, "rust-mutex-sites");
  const build = { ...context, env: { ...context.env, LD_LIBRARY_PATH: libraryPath } };
  await buildCommand(build, [tools.rustc, "--edition=2024", "-Dwarnings", "--cfg", "wl_check_sibling", "-C", "prefer-dynamic",
    `-Lnative=${join(root, "lib")}`, join(context.scratch, "rust-mutex-sites.rs"), "-o", executable]);
  return { executable, libraryPath };
}

function rustFlags(tools: CompilerTools): string[] {
  return ["--edition=2024", `--sysroot=${tools.sysroot}`, "--target=x86_64-unknown-linux-gnu",
    ...(tools.profile === "observe-tsan" ? ["-Zsanitizer=thread", "-Zexternal-clangrt"] : []),
    "-g", "-C", "opt-level=0", "-C", "codegen-units=1", "-C", "force-frame-pointers=yes",
    `-Clinker=${tools.clang}`];
}

async function plugin(context: BuildContext, tools: CompilerTools): Promise<string> {
  if (tools.plugin) return tools.plugin;
  if (!tools.llvmConfig || !tools.cxx) throw new Error("LLVM compiler observer tools are unavailable");
  // Do not pass --ldflags/--libs: static LLVM archives linked into observer.so duplicate cl::opt globals in opt
  const config = await buildCommand(context, [tools.llvmConfig, "--version", "--cxxflags"]);
  const [version, ...flags] = config.stdout.trim().split(/\s+/);
  if (version !== "23.1.5") throw new Error("LLVM compiler observer requires the pinned LLVM 23.1.5 profile");
  const output = join(context.scratch, "observer.so");
  await buildCommand(context, [tools.cxx, "-fPIC", "-shared", join(context.scratch, "observer-pass.cpp"), "-o", output, ...flags]);
  return output;
}

async function compileUnit(context: BuildContext, tools: CompilerTools, language: "c" | "rust",
  mutex: RustMutexDriver | null): Promise<void> {
  const file = join(context.scratch, language === "c" ? "source.c" : "source.rs");
  const input = join(context.scratch, `${language}.ll`);
  if (language === "c") {
    await tools.beforeCCompile?.();
    const invocation = cCompilerInvocation(tools.clang, context.scratch, tools.profile ?? "observe");
    await buildCommand({ ...context, root: context.scratch }, [...invocation.slice(0, -1), "-S", "-emit-llvm", file, "-o", input]);
  } else {
    const compilerContext = mutex ? { ...context, env: { ...context.env, LD_LIBRARY_PATH: mutex.libraryPath,
      WL_OBSERVER_SOURCE: file, WL_RUST_MUTEX_SITES: join(context.scratch, "rust-mutex-sites.jsonl") } } : context;
    await buildCommand(compilerContext, [mutex?.executable ?? tools.rustc, ...rustFlags(tools), "--crate-name", "witness_compiler",
      "--crate-type", context.host === "rust" ? "bin" : "lib", "--emit", "llvm-ir",
      "--extern", `witness_runtime=${join(context.scratch, "libwitness_runtime.rlib")}`, file, "-o", input]);
  }
}

async function instrumentUnit(context: BuildContext, tools: CompilerTools, pass: string, language: "c" | "rust",
  focus: CompilerFocus, units: SourceUnits, mutex: RustMutexDriver | null, assertions?: GenericResult["assertions"],
  mixed?: Record<"c" | "rust", MixedUnitIdentity>)
  : Promise<{ text: string; rustGlobalAllocator: boolean }> {
  const file = join(context.scratch, language === "c" ? "source.c" : "source.rs");
  const input = join(context.scratch, `${language}.ll`);
  const output = join(context.scratch, `${language}.observed.ll`);
  const inventoryFile = join(context.scratch, `${language}.inventory`);
  const selection = focus.kind === "source-lines" ? `source-lines:${focus.lines[language].join(",")}` : focus.kind;
  const observerContext = { ...context, env: { ...context.env, WL_OBSERVER_SOURCE: file,
    ...(language === "c" ? tools.cPreflightEnv : {}),
    WL_OBSERVER_PEER_IR: units.c && units.rust ? resolve(context.root, context.scratch, `${language === "c" ? "rust" : "c"}.ll`) : undefined,
    WL_OBSERVER_RUNTIME_IR: units.rust ? resolve(context.root, context.scratch, "witness_runtime.ll") : undefined,
    WL_OBSERVER_C_THREAD_PROFILE: !units.rust && tools.profile !== "observe-tsan" ? "1" : "0",
    WL_OBSERVER_THREAD_HANDOFF_PROFILE: tools.profile !== "observe-tsan" ? (units.rust ? "mixed" : "single") : "0",
    WL_RUST_PTHREAD_CUSTODY: mutex && (!units.c || (context.host === "rust" && tools.profile === "observe")) ? "1" : "0",
    ...(language === "rust" && units.c && context.host === "rust" && tools.profile === "observe"
      ? { WL_RUST_INERT_C_IR: join(context.scratch, "c.observed.ll") } : {}),
    WL_OBSERVER_LANGUAGE: language, WL_OBSERVER_MODE: "memory", WL_OBSERVER_FOCUS: selection, WL_OBSERVER_INVENTORY: inventoryFile,
    WL_PROCESS_SUMMARY: language === "c" || mixed ? tools.processSummary?.path : undefined,
    WL_PROCESS_SUMMARY_SHA256: language === "c" || mixed ? tools.processSummary?.sha256 : undefined,
    ...(mixed ? { WL_PROCESS_MIXED: "1", WL_PROCESS_UNIT_IR_SHA256: mixed[language].irSha256,
      WL_PROCESS_PEER_IR_SHA256: mixed[language === "c" ? "rust" : "c"].irSha256 } : {}),
    ...(language === "rust" ? mutex ? { WL_RUST_MUTEX_SITES: join(context.scratch, "rust-mutex-sites.jsonl") }
      : { WL_RUST_MUTEX_UNAVAILABLE: "1" } : {}),
    ...(language === "c" && assertions?.length ? { WL_ASSERT_SITES: assertions.map((item) =>
      `${item.line}:${item.column}:${item.siteId.slice("g-c-assert-".length)}`).join(",") } : {}) } };
  const pipeline = language === "c" && tools.profile === "observe-tsan" ? "wl-observe,tsan-module,function(tsan)" : "wl-observe";
  await buildCommand(observerContext, [tools.opt, "-load-pass-plugin", pass, `-passes=${pipeline}`, "-verify-each", "-S", input, "-o", output]);
  const text = await readBoundedFile(inventoryFile, 2_097_152);
  await buildCommand(context, [tools.clang, "-c", "-x", "ir", output, "-o", join(context.scratch, `${language}.o`)]);
  return { text, rustGlobalAllocator: text.split("\n").includes("WL_RUST_GLOBAL_ALLOCATOR") };
}

async function allocatorMetadata(context: BuildContext, tools: CompilerTools): Promise<string> {
  const archive = join(context.scratch, "libwitness_compiler.rlib");
  await buildCommand(context, [tools.rustc, ...rustFlags(tools), "--cap-lints=allow", "--crate-name", "witness_compiler",
    "--crate-type", "rlib", "--extern", `witness_runtime=${join(context.scratch, "libwitness_runtime.rlib")}`,
    join(context.scratch, "source.rs"), "-o", archive]);
  const members = (await buildCommand(context, ["ar", "t", archive])).stdout.trim().split("\n");
  const objects = members.filter((name) => /^libwitness_compiler\.witness_compiler\.[a-f0-9]+-cgu\.0\.rcgu\.o$/.test(name));
  if (members.length !== 3 || objects.length !== 1 || !members.includes("lib.rmeta") || !members.includes("lib.rmeta-link")) {
    throw new BuildFailure("Unsupported Rust allocator metadata archive", "The Rust metadata archive has unexpected members");
  }
  // Keep the original crate metadata while linking only the observed object
  await buildCommand(context, ["ar", "d", archive, objects[0]!]);
  const retained = (await buildCommand(context, ["ar", "t", archive])).stdout.trim().split("\n");
  if (retained.length !== 2 || !retained.includes("lib.rmeta") || !retained.includes("lib.rmeta-link")) {
    throw new BuildFailure("Invalid Rust allocator metadata archive", "The Rust metadata archive retained unexpected members");
  }
  return archive;
}

async function link(context: BuildContext, units: SourceUnits, tools: CompilerTools, metadata: string | null,
  audit?: { env: NodeJS.ProcessEnv; wrapper: string }): Promise<string> {
  const output = join(context.scratch, "instrumented");
  const transport = join(context.scratch, "transport.o");
  const objects = [...(units.c ? [join(context.scratch, "c.o")] : []), ...(units.rust ? [join(context.scratch, "rust.o")] : []),
    ...["recorder.o", "witness-events.o", "locks.o", "lock-threads.o", "lock-barriers.o", "observer-bridge.o"].map((name) => join(context.scratch, name))];
  const linkContext = audit ? { ...context, env: { ...context.env, ...audit.env } } : context;
  const pthreadWrapFlags = tools.profile === "observe-tsan" ? [] : [
    "pthread_create", "pthread_join", "pthread_detach",
    "pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_trylock",
    "pthread_mutex_unlock", "pthread_mutex_destroy",
    "malloc", "calloc", "realloc", "free",
  ].map((sym) => `-Wl,--wrap=${sym}`);
  if (!units.rust) {
    await buildCommand(linkContext, [tools.clang, transport, ...objects, "-pthread", ...pthreadWrapFlags, ...(audit ? [`-fuse-ld=${audit.wrapper}`] : []),
      ...(tools.profile === "observe-tsan" ? ["-fsanitize=thread"] : []), "-o", output]);
  } else {
    const launcher = join(context.scratch, "observer-launcher.rs");
    const launcherAlloc = metadata ? "" : [
      "struct __WitnessLaneGlobalAlloc;",
      "unsafe extern \"C\" {",
      "    fn __wl_rust_untracked_alloc_sized(address: u64, size: u64);",
      "    fn __wl_rust_untracked_dealloc(address: u64);",
      "    fn __wl_rust_alloc_guard_enter();",
      "    fn __wl_rust_alloc_guard_leave();",
      "    fn __wl_rust_quarantine_dealloc(address: u64, size: u64) -> i32;",
      "}",
      "unsafe impl std::alloc::GlobalAlloc for __WitnessLaneGlobalAlloc {",
      "    unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {",
      "        unsafe { __wl_rust_alloc_guard_enter(); }",
      "        let ptr = unsafe { std::alloc::System.alloc(layout) };",
      "        unsafe { __wl_rust_alloc_guard_leave(); }",
      "        if !ptr.is_null() { unsafe { __wl_rust_untracked_alloc_sized(ptr as usize as u64, layout.size() as u64); } }",
      "        ptr",
      "    }",
      "    unsafe fn alloc_zeroed(&self, layout: std::alloc::Layout) -> *mut u8 {",
      "        unsafe { __wl_rust_alloc_guard_enter(); }",
      "        let ptr = unsafe { std::alloc::System.alloc_zeroed(layout) };",
      "        unsafe { __wl_rust_alloc_guard_leave(); }",
      "        if !ptr.is_null() { unsafe { __wl_rust_untracked_alloc_sized(ptr as usize as u64, layout.size() as u64); } }",
      "        ptr",
      "    }",
      "    unsafe fn realloc(&self, ptr: *mut u8, layout: std::alloc::Layout, new_size: usize) -> *mut u8 {",
      "        if !ptr.is_null() { unsafe { __wl_rust_untracked_dealloc(ptr as usize as u64); } }",
      "        unsafe { __wl_rust_alloc_guard_enter(); }",
      "        let next = unsafe { std::alloc::System.realloc(ptr, layout, new_size) };",
      "        unsafe { __wl_rust_alloc_guard_leave(); }",
      "        if !next.is_null() { unsafe { __wl_rust_untracked_alloc_sized(next as usize as u64, new_size as u64); } }",
      "        next",
      "    }",
      "    unsafe fn dealloc(&self, ptr: *mut u8, layout: std::alloc::Layout) {",
      "        if !ptr.is_null() {",
      "            if unsafe { __wl_rust_quarantine_dealloc(ptr as usize as u64, layout.size() as u64) } != 0 {",
      "                return;",
      "            }",
      "        }",
      "        unsafe { __wl_rust_alloc_guard_enter(); }",
      "        unsafe { std::alloc::System.dealloc(ptr, layout) };",
      "        unsafe { __wl_rust_alloc_guard_leave(); }",
      "    }",
      "}",
      "#[global_allocator]",
      "static __WITNESSLANE_GLOBAL_ALLOC: __WitnessLaneGlobalAlloc = __WitnessLaneGlobalAlloc;",
      "",
    ].join("\n");
    await writeFile(launcher, `#![no_main]\nextern crate witness_runtime;\n${metadata ? "extern crate witness_compiler;\n" : ""}${launcherAlloc}`,
      { flag: "wx", mode: 0o644 });
    // Pre-link keeps recorder setup ahead of authored preinitializers and places
    // authored and runtime objects ahead of libstd/libgcc archives so GNU ld resolves our __wrap_* symbols first
    await buildCommand(linkContext, [tools.rustc, ...rustFlags(tools), "--extern", `witness_runtime=${join(context.scratch, "libwitness_runtime.rlib")}`,
      ...(metadata ? ["--extern", `witness_compiler=${metadata}`] : []),
      launcher, `-Zpre-link-arg=${transport}`, ...objects.map((object) => `-Zpre-link-arg=${object}`),
      `-Clink-arg=${join(context.scratch, "libwitness_runtime.rlib")}`,
      "-Clink-arg=-pthread", ...pthreadWrapFlags.map((flag) => `-Clink-arg=${flag}`), ...(audit ? [`-Clink-arg=-fuse-ld=${audit.wrapper}`] : []),
      ...(tools.profile === "observe-tsan" ? ["-Clink-arg=-fsanitize=thread"] : []), "-o", output]);
  }
  return output;
}

export async function buildCompilerObserver(context: BuildContext, units: SourceUnits, tools: CompilerTools,
  focus: CompilerFocus = { kind: "all" }, assertions?: GenericResult["assertions"]): Promise<{ executable: string; inventory: CompilerInventory;
    buildUnits?: ({ language: "c" | "rust" } & MixedUnitIdentity)[]; buildAuxiliaryUnits: BuildAuxiliaryUnit[];
    buildLinkProof?: PeerLinkProof }> {
  if (!units[context.host]) throw new BuildFailure("Host source is missing", "");
  const pass = await plugin(context, tools);
  const runtime = await buildRuntimeHelpers(context, { clang: tools.clang, rustc: tools.rustc,
    rustFlags: rustFlags(tools), profile: tools.profile ?? "observe" }, units.rust);
  const mutex = units.rust ? await rustMutexDriver(context, tools) : null;
  const inventory: CompilerInventory = { sites: [], skipped: [] };
  let rustGlobalAllocator = false;
  const languages = (["c", "rust"] as const).filter((language) => units[language]);
  const useMixed = units.c && units.rust && tools.profile !== "observe-tsan" &&
    tools.processSummary?.sha256 === PROCESS_PROVIDER_PROFILE_SHA256;
  const digest = async (path: string, limit: number, noFollow = false) => (await digestCaptureFile(path, limit, noFollow)).hash;
  const sourcePaths = { c: join(context.scratch, "source.c"), rust: join(context.scratch, "source.rs") };
  const compilerPaths = { c: tools.clang, rust: tools.rustc };
  const initial = new Map(await Promise.all(languages.map(async (language) => [language, {
    sourceSha256: await digest(sourcePaths[language], 2_097_152, true),
    compilerSha256: await digest(compilerPaths[language], 512 * 1024 * 1024),
    ...(language === "rust" && mutex ? { driverSha256: await digest(mutex.executable, 512 * 1024 * 1024) } : {}),
  }] as const)));
  // Both original units must exist before either pass inspects its peer
  for (const language of languages) await compileUnit(context, tools, language, mutex);
  const measured = new Map(await Promise.all(languages.map(async (language) => [language, { ...initial.get(language)!,
    irSha256: await digest(join(context.scratch, `${language}.ll`), 8 * 1024 * 1024, true) }] as const)));
  const mixed = useMixed ? { c: measured.get("c")!, rust: measured.get("rust")! } : undefined;
  const outputs: { language: "c" | "rust"; text: string }[] = [];
  for (const language of languages) {
    const result = await instrumentUnit(context, tools, pass, language, focus, units, mutex, assertions, mixed);
    outputs.push({ language, text: result.text });
    rustGlobalAllocator ||= result.rustGlobalAllocator;
  }
  let inventoryOutputs = outputs;
  if (mixed) {
    const merged = mixedProcessProviders(outputs.map(({ language, text }) => ({ language, text,
      identity: { ...mixed[language], peer: mixed[language === "c" ? "rust" : "c"] } })),
    { c: mixed.c.sourceSha256, rust: mixed.rust.sourceSha256 });
    inventoryOutputs = merged.outputs;
    if (merged.evidence) inventory.processProviderEvidence = merged.evidence;
  }
  for (const output of inventoryOutputs) {
    const parsed = compilerInventory(output.text, output.language, !mixed && output.language === "c" ? tools.processSummary?.sha256 : undefined);
    if (parsed.processProviderEvidence?.count) {
      if (units.rust) throw new Error("Mixed process provider effects are not analyzed");
      const source = await readBoundedFile(sourcePaths.c, 65_536);
      const sourceHash = await sha256(source);
      if (parsed.processProviderEvidence.obligations.some(({ sourceSha256 }) => sourceSha256 !== sourceHash)) {
        throw new Error("Process provider source binding differs");
      }
    }
    appendCompilerInventory(inventory, parsed, !units.rust);
  }
  if (inventory.sites.length > 4096 || inventory.skipped.length > 4096) throw new Error("Compiler inventory exceeds the recording limit");
  const metadata = rustGlobalAllocator ? await allocatorMetadata(context, tools) : null;
  const provider = inventory.processProviderEvidence;
  const peers = provider && "version" in provider ? provider.peerObligations ?? [] : [];
  if (peers.length && !tools.linkerAudit) throw new Error("Mixed peer linker audit is required");
  const audit = peers.length && tools.linkerAudit ? await createLinkerAudit(resolve(context.scratch), tools.linkerAudit.wrapper,
    tools.linkerAudit.linker, !!context.guest) : undefined;
  const executable = await link(context, units, tools, metadata,
    audit && tools.linkerAudit ? { env: audit.env, wrapper: tools.linkerAudit.wrapper } : undefined);
  if (tools.profile !== "observe-tsan" && tools.processSummary?.sha256 === PROCESS_PROVIDER_PROFILE_SHA256) {
    inventory.runtimeEffects = await runtimeEffects(context, tools.opt, pass, runtime.units, runtime.irPaths);
  }
  let buildLinkProof: PeerLinkProof | undefined;
  const direct = peers.filter((peer) => peer.kind === "direct");
  const receipt = audit ? await audit.read(executable) : undefined;
  if (receipt && direct.length) {
    // The audit covers linked objects; separate launch evidence is still required
    const cPath = join(context.scratch, "c.o"), rustPath = join(context.scratch, "rust.o");
    const [c, rust, image] = await Promise.all([
      readCaptureBytes(cPath, 512 * 1024 * 1024), readCaptureBytes(rustPath, 512 * 1024 * 1024),
      readCaptureBytes(executable, 512 * 1024 * 1024),
    ]);
    buildLinkProof = PeerLinkProofSchema.parse(verifyPeerBindings(receipt,
      { c: { path: cPath, bytes: c }, rust: { path: rustPath, bytes: rust } }, image, direct));
  }
  await runtime.verify();
  // Recheck every measured unit after observation and final linking
  for (const language of languages) {
    const identity = measured.get(language)!;
    if (await digest(sourcePaths[language], 2_097_152, true) !== identity.sourceSha256 ||
        await digest(join(context.scratch, `${language}.ll`), 8 * 1024 * 1024, true) !== identity.irSha256 ||
        await digest(compilerPaths[language], 512 * 1024 * 1024) !== identity.compilerSha256 ||
        (language === "rust" && mutex && await digest(mutex.executable, 512 * 1024 * 1024) !== identity.driverSha256)) {
      throw new Error("Compiler input changed during observation");
    }
  }
  return { executable, inventory, buildAuxiliaryUnits: runtime.units, ...(buildLinkProof ? { buildLinkProof } : {}),
    buildUnits: languages.map((language) => ({ language, ...measured.get(language)! })) };
}
