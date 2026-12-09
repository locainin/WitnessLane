import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readRecording } from "../../../../src/core/recording/index";
import type { BuildContext } from "../../../../tools/capture/build/command";
import { prepareGeneric } from "../../../../tools/capture/generic/prepare";
import { runCPreflight } from "../../../../tools/capture/generic/c-preflight/run";
import { buildCompilerObserver } from "../../../../tools/capture/llvm-observer/build";
import { bridgeHeaders, compilerHeaders, readCompilerBridgeSource, readCompilerPassSource } from "../../../../tools/capture/llvm-observer/source";
import { normalizeCapture } from "../../../../tools/standalone/normalize";
import { planSource } from "../../../../tools/standalone/plan";
import { run } from "../../../../tools/capture/supervisor";
import type { RawStream } from "../../../../tools/capture/io/streams";
import { compilerTools, cachedPlugin, cachedRustMutexDriver, rustResolverAssets } from "./cache";
import { expect } from "bun:test";

// Captures a supplied C or Rust source with the compiler observer
// Runs the actual observer and normalizes its recorded evidence
// Keeps target configuration explicit and temporary files isolated



export async function captureObserved(original: string, targetEnv: Readonly<Record<string, string>> = {},
  runtimeEnv: Readonly<Record<string, string>> = {}, options: {
    args?: readonly string[]; guest?: boolean; rustMutexDriver?: string; withoutRustSrc?: boolean; recordBinaryHash?: boolean;
    selection?: string; retainCIr?: boolean; retainOriginalCIr?: boolean; retainRuntimeIr?: boolean;
    archive?: RawStream;
  } = {}) {
  const work = await mkdtemp(join(tmpdir(), "wl-observer-pipeline-"));
  try {
    const planned = await planSource({ source: original, runId: randomUUID(), inspectionId: randomUUID(),
      targetEnv: Object.entries(targetEnv), captureOptions: { profile: "observe" },
      ...(options.selection ? { selection: options.selection } : {}) });
    if (!planned.ok) throw new Error(planned.message);
    const assets = [["native/recorder/witness.c", "witness.c"], ["native/recorder/witness-events.c", "witness-events.c"],
      ["native/recorder/witness-events-internal.h", "witness-events-internal.h"], ["native/recorder/witness.h", "witness.h"],
      ["native/recorder/libc-build-id.h", "libc-build-id.h"],
      ["native/recorder/transport.c", "transport.c"], ["native/recorder/transport.h", "transport.h"],
      ["native/generic/witness-generic.h", "witness-generic.h"], ["native/generic/locks.c", "locks.c"], ["native/generic/lock-threads.c", "lock-threads.c"],
      ["native/generic/lock-barriers.c", "lock-barriers.c"], ["native/generic/locks-internal.h", "locks-internal.h"],
      ["native/generic/locks.h", "locks.h"], ["tools/capture/llvm-observer/pass.cpp", "observer-pass.cpp"],
      ...compilerHeaders.map((name) => [`tools/capture/llvm-observer/${name}`, name] as const),
      ...bridgeHeaders.map((name) => [`tools/capture/llvm-observer/${name}`, name] as const),
      ["tools/capture/llvm-observer/process-provider-effects.json", "process-provider-effects.json"],
      ...rustResolverAssets,
      ["tools/capture/llvm-observer/native-bridge.c", "observer-bridge.c"],
      ["native/rust-runtime/witness.rs", "witness.rs"], ["native/generic/locks.rs", "locks.rs"],
      ["native/generic/check.rs", "check.rs"]] as const;
    const buildDependencies: Record<string, string> = {};
    for (const [from, to] of assets) {
      await mkdir(dirname(join(work, to)), { recursive: true });
      await copyFile(from, join(work, to));
      buildDependencies[to] = createHash("sha256").update(await readFile(from)).digest("hex");
    }
    const units = { c: planned.plan.units.c !== "", rust: planned.plan.units.rust !== "" };
    const context: BuildContext = { root: work, scratch: work, host: planned.plan.host, builds: [],
      ...(options.guest === undefined ? {} : { guest: options.guest }),
      env: { PATH: process.env["PATH"] ?? "", HOME: work, TMPDIR: work, LANG: "C" }, interrupted: () => null };
    const tools = compilerTools();
    if (units.c) {
      await writeFile(join(work, "original-source.c"), planned.plan.units.c);
      await writeFile(join(work, "source.c"), planned.plan.units.c);
    }
    const cRange = planned.plan.unitRanges.c;
    if (units.c && !cRange) throw new Error("Expected C source range");
    const preflight = units.c && cRange ? await runCPreflight(context, tools.clang, "observe", planned.plan.units.c, undefined, cRange) : undefined;
    const prepared = await prepareGeneric(planned.plan, "compiler", preflight?.receipt);
    // Snapshot the copied inputs before building or running the target
    const pass = await readCompilerPassSource(join(work, "observer-pass.cpp"));
    const bridge = await readCompilerBridgeSource(join(work, "observer-bridge.c"));
    const sources = [];
    for (const language of ["c", "rust"] as const) {
      if (!units[language]) continue;
      const source = join(work, language === "c" ? "source.c" : "source.rs");
      await writeFile(source, prepared.adapted.source[language]);
      sources.push({ id: language, text: prepared.adapted.source[language], file: source });
    }
    const rustRoot = units.rust ? spawnSync("rustup", ["run", "nightly-2026-08-01", "rustc", "--print", "sysroot"],
      { encoding: "utf8", timeout: 30_000 }) : null;
    if (rustRoot && rustRoot.status !== 0) throw new Error(rustRoot.stderr);
    const compilerSysroot = rustRoot?.stdout.trim() || work;
    let sysroot = compilerSysroot;
    if (units.rust && options.withoutRustSrc) {
      const target = "x86_64-unknown-linux-gnu";
      sysroot = join(work, "source-free-sysroot");
      const rustlib = join(sysroot, "lib/rustlib", target);
      await mkdir(rustlib, { recursive: true });
      await symlink(join(compilerSysroot, "lib/rustlib", target, "lib"), join(rustlib, "lib"));
    }
    const toolDigests = { clang: createHash("sha256").update(await readFile(tools.clang)).digest("hex"),
      ...(units.rust ? { rustc: createHash("sha256").update(await readFile(join(compilerSysroot, "bin", "rustc"))).digest("hex") } : {}) };
    const plugin = await cachedPlugin(tools);
    const rustMutexDriver = options.rustMutexDriver ??
      (units.rust && !options.guest ? await cachedRustMutexDriver(compilerSysroot) : undefined);
    const built = await buildCompilerObserver(context, units, {
      ...tools, plugin, rustc: units.rust ? join(compilerSysroot, "bin", "rustc") : "rustc", sysroot,
      compilerSysroot, profile: "observe",
      processSummary: { path: join(work, "process-provider-effects.json"),
        sha256: buildDependencies["process-provider-effects.json"]! },
      ...(preflight ? { beforeCCompile: () => preflight.verify(prepared.adapted.source.c), cPreflightEnv: preflight.optEnv } : {}),
      ...(rustMutexDriver ? { rustMutexDriver } : {}),
    });
    const target = await run([built.executable, ...(options.args ?? [])], work, { ...context.env, ...targetEnv, ...runtimeEnv },
      10_000, 8 * 1024 * 1024, [], undefined, undefined, options.archive, undefined, { recorded: true });
    if (target.execution.termination !== "exited" || target.execution.code !== "0") throw new Error(`Observer target failed: ${target.stderr}`);
    const binarySha256 = options.recordBinaryHash ? createHash("sha256").update(await readFile(built.executable)).digest("hex") : undefined;
    const bundle = await normalizeCapture({ plan: planned.plan, mode: "compiler", profile: "observe", compilerInventory: built.inventory,
      compilerSources: { pass, bridge }, sources, ...(binarySha256 ? { binarySha256 } : {}),
      toolchain: "compiler test", runResult: target, buildCommands: context.builds.map(({ command }) => command),
      buildRoot: work, buildDependencies, buildTools: { ...toolDigests,
        ...(built.buildUnits?.find(({ language }) => language === "rust")?.driverSha256
          ? { rustDriver: built.buildUnits.find(({ language }) => language === "rust")!.driverSha256! } : {}) },
      ...(built.buildUnits ? { buildUnits: built.buildUnits } : {}), buildAuxiliaryUnits: built.buildAuxiliaryUnits,
      ...(preflight ? { cPreflight: preflight.receipt } : {}) });
    const rustIR = units.rust ? { original: await readFile(join(work, "rust.ll"), "utf8"),
      observed: await readFile(join(work, "rust.observed.ll"), "utf8") } : null;
    const cIR = units.c && options.retainCIr ? await readFile(join(work, "c.observed.ll"), "utf8") : null;
    const cOriginalIR = units.c && options.retainOriginalCIr ? await readFile(join(work, "c.ll"), "utf8") : null;
    const runtimeIR = units.rust && options.retainRuntimeIr ? await readFile(join(work, "witness_runtime.ll"), "utf8") : null;
    const symbols = units.c && options.retainCIr ? spawnSync("llvm-nm", ["--extern-only", join(work, "c.o")],
      { encoding: "utf8", timeout: 30_000 }) : null;
    if (symbols && symbols.status !== 0) throw new Error(`Could not inspect C object symbols: ${symbols.stderr}`);
    return { recording: await readRecording(JSON.stringify(bundle)), inventory: built.inventory, stdout: String(target.stdout),
      rustIR, cIR, cOriginalIR, runtimeIR, cSymbols: symbols?.stdout ?? null, builds: context.builds, target };
  } finally { await rm(work, { recursive: true, force: true }); }
}

// Compiles observer fixtures with warnings treated as errors
// Checks both ordinary and optimized compilation
// Keeps temporary source and object files isolated


export async function strictSource(source: string, language: "C" | "Rust") {
  const work = await mkdtemp(join(tmpdir(), "witness-strict-source-"));
  try {
    const file = join(work, language === "C" ? "target.c" : "target.rs");
    await writeFile(file, source);
    for (const level of [0, 2]) {
      const args = language === "C"
        ? ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", `-O${level}`, "-c", file]
        : ["--edition=2024", "-Dwarnings", "-C", `opt-level=${level}`, "--emit=metadata", file];
      const compiled = spawnSync(language === "C" ? "clang" : "rustc", [...args, "-o", join(work, `out-${level}`)],
        { encoding: "utf8", timeout: 30_000 });
      expect(compiled.status, compiled.stderr).toBe(0);
      expect(compiled.stderr).toBe("");
    }
  } finally { await rm(work, { recursive: true, force: true }); }
}
