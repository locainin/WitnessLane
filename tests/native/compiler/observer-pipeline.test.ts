// What: Tests native compiler observer bridge, mixed C/Rust pipeline, profile, naked baseline, and vfork preflight.
// Why: Exercises real compiled C/Rust binaries and LLVM observer pass hooks to catch ABI, compiler, or kernel regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { accessLockContexts, nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import { nativeHistory } from "../../../src/core/journal/history";
import { decodeNativeJournal } from "../../../src/core/journal/records";
import { unqualifiedPthreadMutexes } from "../../../src/core/mutex/native/custody";
import { validateRecording } from "../../../src/core/recording/index";
import type { BuildContext } from "../../../tools/capture/build/command";
import { prepareGeneric } from "../../../tools/capture/generic/prepare";
import { buildCompilerObserver } from "../../../tools/capture/llvm-observer/build";
import { bridgeHeaders, compilerHeaders, readCompilerPassSource } from "../../../tools/capture/llvm-observer/source";
import { run, run as runRecorded } from "../../../tools/capture/supervisor";
import { normalizeCapture } from "../../../tools/standalone/normalize";
import { planSource } from "../../../tools/standalone/plan";
import { cachedPlugin, compilerTools, rustResolverAssets } from "../../fixtures/tools/observer/cache";
import { captureObserved } from "../../fixtures/tools/observer/capture";

const observerAssets = [
  ["native/recorder/witness.c", "witness.c"], ["native/recorder/witness-events.c", "witness-events.c"],
  ["native/recorder/witness-events-internal.h", "witness-events-internal.h"], ["native/recorder/witness.h", "witness.h"],
  ["native/recorder/libc-build-id.h", "libc-build-id.h"], ["native/recorder/transport.c", "transport.c"],
  ["native/recorder/transport.h", "transport.h"], ["native/rust-runtime/witness.rs", "witness.rs"],
  ["native/generic/witness-generic.h", "witness-generic.h"], ["native/generic/locks.c", "locks.c"],
  ["native/generic/lock-threads.c", "lock-threads.c"], ["native/generic/lock-barriers.c", "lock-barriers.c"],
  ["native/generic/locks-internal.h", "locks-internal.h"], ["native/generic/locks.h", "locks.h"],
  ["native/generic/locks.rs", "locks.rs"], ["native/generic/check.rs", "check.rs"],
  ["tools/capture/llvm-observer/pass.cpp", "observer-pass.cpp"],
  ...compilerHeaders.map((name) => [`tools/capture/llvm-observer/${name}`, name] as const),
  ...bridgeHeaders.map((name) => [`tools/capture/llvm-observer/${name}`, name] as const),
  ...rustResolverAssets,
  ["tools/capture/llvm-observer/native-bridge.c", "observer-bridge.c"],
] as const;

describe("Observer bridge", () => {
  function command(program: string, args: string[], options: { env?: NodeJS.ProcessEnv; fd?: number } = {}) {
    const result = spawnSync(program, args, {
      encoding: "utf8", timeout: 30_000, env: options.env ?? process.env,
      ...(options.fd === undefined ? {} : { stdio: ["ignore", "pipe", "pipe", options.fd] as const }),
    });
    if (result.status !== 0) throw new Error(`${program}: ${result.stderr}`);
    return result;
  }

  test("Unsupported barrier calls retain the authored location", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-barrier-skip-"));
    try {
      const source = join(work, "source.rs");
      const input = join(work, "source.ll");
      const inventory = join(work, "inventory");
      await writeFile(source, "fn main() {\n    std::sync::Barrier::new(1).wait();\n}\n");
      command("rustup", ["run", "nightly-2026-08-01", "rustc", "-g", "--emit=llvm-ir", source, "-o", input]);
      // Keep rustc's real debug information but weaken the parameter alignment
      const ir = await readFile(input, "utf8");
      const changed = ir.replace(/(call zeroext i1 @\w+7Barrier4wait\(ptr align )8 /, (_, prefix) => prefix + "1 ");
      expect(changed !== ir).toBe(true);
      await writeFile(input, changed);
      const plugin = await cachedPlugin(compilerTools());
      command("opt", ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-disable-output", input],
        { env: { ...process.env, WL_OBSERVER_SOURCE: source, WL_OBSERVER_LANGUAGE: "rust", WL_OBSERVER_MODE: "memory",
          WL_OBSERVER_INVENTORY: inventory } });
      const line = (await readFile(inventory, "utf8")).split("\n").find((row) =>
        row.startsWith("WL_SKIP ") && row.includes("rust-barrier-wait"));
      const skip = JSON.parse(line!.slice(8));
      expect(skip).toMatchObject({ line: 2, reason: "unsupported-operation" });
      expect(skip.column).toBeGreaterThan(0);
      expect(skip.functionName).toContain("main");
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);

  test("probes share event sequence", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-compiler-bridge-"));
    try {
      const source = join(work, "source.c");
      await writeFile(source, `#include <stdint.h>\n#include <stdatomic.h>\n#include "witness.h"\n\
struct Item { uint64_t slots[2]; };\n\
int main(void) {\n\
  struct Item item = {{11, 21}};\n\
  uint64_t *alias = &item.slots[1];\n\
  witness_event(WITNESS_THREAD_START, "main", 0, 0);\n\
  uint64_t before = *alias;\n\
  *alias = before + 4;\n\
  _Atomic uint32_t atomic = 0;\n\
  atomic_store(&atomic, 1);\n\
  witness_event(WITNESS_THREAD_END, "main", 0, 0);\n\
  return item.slots[1] != 25;\n}\n`);
      const plugin = await cachedPlugin(compilerTools());
      command("clang", ["-std=c11", "-g", "-O0", "-I", resolve("native/recorder"), "-S", "-emit-llvm", source, "-o", join(work, "source.ll")]);
      const inventoryFile = join(work, "inventory.jsonl");
      const transformed = command("opt", ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-S", join(work, "source.ll"), "-o", join(work, "observed.ll")],
        { env: { ...process.env, WL_OBSERVER_SOURCE: source, WL_OBSERVER_LANGUAGE: "c", WL_OBSERVER_MODE: "memory", WL_OBSERVER_INVENTORY: inventoryFile } });
      expect(transformed.stderr).toBe("");
      const sites = (await readFile(inventoryFile, "utf8")).split("\n").filter((line) => line.startsWith("WL_SITE "))
        .map((line) => JSON.parse(line.slice(8)) as { id: number; kind: string; line: number; widthBytes?: number; atomic?: boolean; order?: string });
      expect(sites.every((site) => site.kind === "valueread" || site.kind === "valuewrite")).toBe(true);
      expect(sites.some((site) => site.kind === "valueread" && site.line === 9 && site.widthBytes === 8)).toBe(true);
      expect(sites.some((site) => site.kind === "valuewrite" && site.line === 10 && site.widthBytes === 8)).toBe(true);
      expect(sites.some((site) => site.kind === "valuewrite" && site.line === 12 && site.atomic === true && site.order === "seq_cst")).toBe(true);
      command("clang", [join(work, "observed.ll"), resolve("native/recorder/witness.c"), resolve("native/recorder/witness-events.c"),
        "-DWITNESS_TRANSPORT_TEST_LEGACY", resolve("native/recorder/transport.c"),
        resolve("tools/capture/llvm-observer/native-bridge.c"), "-I", resolve("native/recorder"), "-o", join(work, "target")]);
      const fd = openSync(join(work, "events.jsonl"), "w");
      try { command(join(work, "target"), [], { fd }); } finally { closeSync(fd); }
      const events = (await readFile(join(work, "events.jsonl"), "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line) as { kind: string; site: string; seq: string; value: string; extra: string; observationOrder: string });
      expect(events[0]?.kind).toBe("threadstart");
      expect(events.at(-1)?.kind).toBe("threadend");
      const read = events.find((event) => event.kind === "valueread" && event.value === "21");
      const write = events.find((event) => event.kind === "valuewrite" && event.value === "25");
      expect(read?.site).toMatch(/^g-c-readaddr8-\d+$/);
      expect(write?.site).toMatch(/^g-c-writeaddr8-\d+$/);
      expect(write?.extra).toBe(read?.extra);
      expect(events.map((event) => BigInt(event.seq))).toEqual(events.map((_, index) => BigInt(index + 1)));
      expect(events.map((event) => event.observationOrder)).toEqual(events.map((event) => event.seq));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }, 60_000);

  test("bridge probes preserve errno", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-compiler-errno-"));
    try {
      const source = join(work, "target.c");
      await writeFile(source, `#include <errno.h>
#include <stdint.h>
#include <unistd.h>
#include "witness.h"
extern void __wl_record_memory(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t);
int main(void) {
  witness_event(WITNESS_THREAD_START, "main", 0, 0);
  errno = EDOM;
  __wl_record_memory(4, 1000001, 8, 9, 16);
  if (errno != EDOM) return 1;
  if (!witness_probe_enter()) return 2;
  errno = ERANGE;
  __wl_record_memory(4, 1000001, 8, 9, 16);
  int rejected_errno = errno;
  witness_probe_leave();
  if (rejected_errno != ERANGE) return 3;
  close(3);
  errno = ENOENT;
  __wl_record_memory(4, 1000001, 8, 9, 16);
  int closed_errno = errno;
  witness_event(WITNESS_THREAD_END, "main", 0, 0);
  return closed_errno != ENOENT ? 4 : 0;
}
`);
      const bridge = join(work, "bridge.o");
      command("clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-I", resolve("native/recorder"), "-c",
        resolve("tools/capture/llvm-observer/native-bridge.c"), "-o", bridge]);
      command("clang", [source, bridge, resolve("native/recorder/witness.c"), resolve("native/recorder/witness-events.c"),
        "-DWITNESS_TRANSPORT_TEST_LEGACY", resolve("native/recorder/transport.c"), "-I", resolve("native/recorder"), "-o", join(work, "target")]);
      const fd = openSync(join(work, "events.jsonl"), "w");
      try { command(join(work, "target"), [], { fd }); } finally { closeSync(fd); }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("Observer pipeline", () => {
  const rustRoot = spawnSync("rustup", ["run", "nightly-2026-08-01", "rustc", "--print", "sysroot"], { encoding: "utf8" });
  const rustc = join(rustRoot.stdout?.trim() ?? "", "bin", "rustc");
  const available = rustRoot.status === 0 &&
    ["clang", "clang++", "llvm-config", "opt"].every((name) => spawnSync(name, ["--version"], { encoding: "utf8" }).status === 0);

  for (const [fixture, host] of [["wide-shared.c", "c"], ["wide-shared.rs", "rust"]] as const) {
    test.skipIf(!available)(`mixed access ${host} entry observe`, async () => {
      const work = await mkdtemp(join(tmpdir(), "wl-compiler-pipeline-"));
      try {
        const original = await readFile(`tests/fixtures/native/race/${fixture}`, "utf8");
        const planned = await planSource({ source: original, runId: randomUUID(), inspectionId: randomUUID() });
        if (!planned.ok) throw new Error(planned.message);
        expect(planned.plan.host).toBe(host);
        const prepared = await prepareGeneric(planned.plan, "compiler");
        expect(prepared.probeDiagnostic).toBeNull();
        for (const [from, to] of observerAssets) {
          await mkdir(dirname(join(work, to)), { recursive: true });
          await copyFile(from, join(work, to));
        }
        await Promise.all([
          writeFile(join(work, "source.c"), prepared.adapted.source.c),
          writeFile(join(work, "source.rs"), prepared.adapted.source.rust),
        ]);
        const context: BuildContext = {
          root: work, scratch: work, host, builds: [],
          env: { PATH: process.env["PATH"] ?? "", HOME: work, TMPDIR: work, LANG: "C" }, interrupted: () => null,
        };
        const tools = compilerTools();
        const opt = join(work, "checked-opt");
        const seen = join(work, "peer-ir");
        const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
        await writeFile(opt, `#!/bin/sh\n[ -f "$WL_OBSERVER_PEER_IR" ] || exit 71\n[ -s "$WL_OBSERVER_RUNTIME_IR" ] || exit 72\nprintf '%s|%s|%s\\n' "$WL_OBSERVER_LANGUAGE" "$WL_OBSERVER_PEER_IR" "$WL_OBSERVER_RUNTIME_IR" >> ${quote(seen)}\nexec ${quote(tools.opt)} "$@"\n`);
        await chmod(opt, 0o700);
        const built = await buildCompilerObserver(context, { c: true, rust: true }, {
          ...tools, opt, plugin: await cachedPlugin(tools), rustc, sysroot: rustRoot.stdout.trim(), profile: "observe",
        }).catch((error: unknown) => { throw new Error(`${String(error)}\n${context.builds.at(-1)?.stderr ?? ""}`); });
        expect(built.buildUnits?.map(({ language }) => language)).toEqual(["c", "rust"]);
        expect((await readFile(seen, "utf8")).trim().split("\n")).toEqual([
          `c|${join(work, "rust.ll")}|${join(work, "witness_runtime.ll")}`,
          `rust|${join(work, "c.ll")}|${join(work, "witness_runtime.ll")}`,
        ]);
        const target = await run([built.executable], work, context.env,
          10_000, 8 * 1024 * 1024, [], undefined, undefined, undefined, undefined, { recorded: true });
        expect(target.execution.code, target.stderr).toBe("0");
        expect(target.stdout).toBe("inbound=100000000000023 outbound=900000000000025\n");
        const compilerSources = {
          pass: await readCompilerPassSource("tools/capture/llvm-observer/pass.cpp"),
          bridge: await readFile("tools/capture/llvm-observer/native-bridge.c", "utf8"),
        };
        const recording = await normalizeCapture({
          plan: planned.plan, mode: "compiler", compilerInventory: built.inventory, compilerSources,
          sources: [
            { id: "c", text: prepared.adapted.source.c, file: join(work, "source.c") },
            { id: "rust", text: prepared.adapted.source.rust, file: join(work, "source.rs") },
          ],
          toolchain: "compiler test", runResult: target,
        });
        const validated = await validateRecording(JSON.stringify(recording));
        if (validated.kind !== "native") throw new Error("Expected validated native recording");
        const sites = new Map(recording.timeline.siteMap.map((item) => [item.id, item]));
        const events = recording.timeline.events.filter((item) => item.memory?.widthBytes === 8);
        const contexts = nativeAccessEvidence(validated.trace, validated.trace.envelope.rawChannels)?.contexts ?? null;
        expect(accessLockContexts(validated.trace, validated.trace.envelope.rawChannels)).toBeNull();
        const locked = events.filter((event) => contexts?.get(event.id)?.length === 1);
        expect(new Set(locked.map((event) => sites.get(event.siteId!)?.language))).toEqual(new Set(["c", "rust"]));
        expect(locked.some((event) => event.kind === "valueread" && event.value === "100000000000003")).toBe(true);
        expect(locked.some((event) => event.kind === "valuewrite" && event.value === "900000000000025")).toBe(true);
        expect(recording.compilerInventory?.sites.length).toBeGreaterThan(4);
        expect(recording.timeline.instrumentation.name).toBe("compiler-native-probes");
      } finally { await rm(work, { recursive: true, force: true }); }
    }, 120_000);
  }

  test.skipIf(!available)("compiler lock order controls", async () => {
    const original = await readFile("tests/fixtures/native/mutex/lock-history.c", "utf8");
    const start = `int main(int argc, char **argv) {
    if (argc != 2) return 2;
    control = argv[1][0] - '0';`;
    expect(original).toContain(start);
    for (const control of [0, 1, 2]) {
      const source = original.replace(start, `int main(void) {\n    control = ${control};`);
      const { recording } = await captureObserved(source);
      if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native evidence");
      const evidence = recording.native.envelope;
      const raw = evidence.rawChannels!.native.text;
      const sites = new Set(recording.timeline.bundle.siteMap.map((site) => site.id));
      const journal = decodeNativeJournal(raw, sites, false);
      expect(journal.status).toBe("valid");
      const unqualified = unqualifiedPthreadMutexes(journal.records, evidence);
      expect(unqualified.size).toBe(0);
      const result = nativeHistory(raw, sites, unqualified);
      expect(result?.limited).toBe(false);
      expect(result?.orders).toHaveLength(control === 0 ? 1 : 0);
      expect(result?.joins.filter((join) => join.status === "completed")).toHaveLength(2);
    }
  }, 120_000);
});

describe("Compiler profile", () => {
  test("Captures without sanitizer", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-observer-profile-"));
    try {
      const source = "#include <stdint.h>\n#include <stdio.h>\nint main(void) { volatile uint64_t value = 9007199254740993ULL; printf(\"%llu\\n\", (unsigned long long)value); return 0; }\n";
      const planned = await planSource({ source, runId: randomUUID(), inspectionId: randomUUID() });
      if (!planned.ok) throw new Error(planned.message);
      const prepared = await prepareGeneric(planned.plan, "compiler");
      expect(prepared.probeDiagnostic).toBeNull();
      for (const [input, output] of observerAssets) {
        await mkdir(dirname(join(work, output)), { recursive: true });
        await copyFile(input, join(work, output));
      }
      await writeFile(join(work, "source.c"), prepared.adapted.source.c);
      const context: BuildContext = {
        root: work, scratch: work, host: "c", builds: [],
        env: { PATH: process.env["PATH"] ?? "", HOME: work, TMPDIR: work, LANG: "C" }, interrupted: () => null,
      };
      const tools = compilerTools();
      const built = await buildCompilerObserver(context, { c: true, rust: false }, {
        ...tools, plugin: await cachedPlugin(tools), rustc: join(work, "unavailable-rustc"), sysroot: join(work, "unavailable-sysroot"),
      });
      for (const command of context.builds.map((build) => build.command.join(" "))) {
        expect(command).not.toContain("-fsanitize=thread");
        expect(command).not.toContain("tsan-module");
      }
      const symbols = spawnSync("nm", ["-a", built.executable], { encoding: "utf8" });
      expect(symbols.status).toBe(0);
      expect(symbols.stdout).not.toContain("__tsan_");
      const dynamic = spawnSync("readelf", ["-d", built.executable], { encoding: "utf8" });
      expect(dynamic.status, dynamic.stderr).toBe(0);
      expect(dynamic.stdout).not.toMatch(/tsan/i);
      expect(await readFile(join(work, "c.observed.ll"), "utf8")).not.toContain("__tsan_");
      const target = await runRecorded([built.executable], work, context.env, 10_000, 8 * 1024 * 1024,
        [], undefined, undefined, undefined, undefined, { recorded: true });
      expect(target.execution.code, target.stderr).toBe("0");
      expect(target.stdout).toBe("9007199254740993\n");
      expect(target.raw).toContain("9007199254740993");
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 60_000);
});

describe("Naked baseline", () => {
  const moduleText = (protectedNaked: boolean, addedNaked = false) => `
define internal void @"aliased.$raw"() ${protectedNaked ? "naked" : ""} { ret void }
define void @main() { ret void }
${addedNaked ? "define internal void @added() naked { ret void }" : ""}
`;

  test("Rejects changed naked classifications", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-naked-baseline-"));
    try {
      const source = join(work, "source.c");
      const baseline = join(work, "baseline.ll");
      const receipt = join(work, "receipt.txt");
      const input = join(work, "final.ll");
      await writeFile(source, "void source(void);\n");
      const tools = compilerTools();
      const plugin = await cachedPlugin(tools);
      const hash = (text: string) => createHash("sha256").update(text).digest("hex");
      const cases = [
        ["matching alias", moduleText(true), moduleText(true), "aliased.$raw\n", "good", false],
        ["removed naked", moduleText(true), moduleText(false), "aliased.$raw\n", "good", true],
        ["added naked", moduleText(true), moduleText(true, true), "aliased.$raw\nadded\n", "good", true],
        ["missing receipt", moduleText(true), moduleText(true), "", "good", true],
        ["changed baseline bytes", moduleText(true), moduleText(true), "aliased.$raw\n", "bad-baseline", true],
        ["interrupt in final", moduleText(true), `${moduleText(true)}\ndefine x86_intrcc void @interrupt(ptr byval(i8) %frame) { ret void }\n`, "aliased.$raw\n", "good", true],
      ] as const;
      for (const [name, original, current, symbols, mode, rejected] of cases) {
        await writeFile(baseline, original);
        await writeFile(receipt, symbols);
        await writeFile(input, current);
        const env = {
          ...process.env, WL_OBSERVER_SOURCE: source, WL_OBSERVER_LANGUAGE: "c", WL_OBSERVER_MODE: "memory",
          WL_OBSERVER_NAKED_BASELINE: baseline, WL_OBSERVER_NAKED_RECEIPT: receipt,
          WL_OBSERVER_NAKED_BASELINE_SHA256: mode === "bad-baseline" ? hash("") : hash(original),
          WL_OBSERVER_NAKED_RECEIPT_SHA256: hash(symbols),
        };
        const transformed = spawnSync(tools.opt, ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-S", input, "-o", join(work, "out.ll")],
          { encoding: "utf8", timeout: 30_000, env });
        if (rejected) {
          expect(transformed.status === 0, name).toBe(false);
          expect(transformed.stderr, name).toContain(name.startsWith("interrupt") ? "unsupported-calling-convention" : "naked preflight");
        } else expect(transformed.status, `${name}: ${transformed.stderr}`).toBe(0);
      }
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);
});

describe("vfork preflight", () => {
  const sources = [
    ["direct vfork", `#define _GNU_SOURCE\n#include <unistd.h>\nint main(void) { pid_t p = vfork(); if (!p) _exit(0); return p < 0; }\n`, "fatal"],
    ["shared clone", `#define _GNU_SOURCE\n#include <sched.h>\nint main(void) { return clone(0, 0, CLONE_VM, 0); }\n`, "fatal"],
    ["inline syscall", `int main(void) { __asm__ volatile ("syscall" : : "a"(58) : "rcx", "r11", "memory"); return 0; }\n`, "fatal"],
    ["dynamic vfork", `#include <dlfcn.h>\nint main(void) { return dlsym(RTLD_DEFAULT, "vfork") == 0; }\n`, "fatal"],
    ["unknown vfork-compatible pointer", `int main(int n, char **v) { if (n < 2) return 0; int (*p)(void) = (void *)v[1]; return p(); }\n`, "indirect"],
    ["unreviewed syscall", `#define _GNU_SOURCE\n#include <unistd.h>\n#include <sys/syscall.h>\nint main(void) { return syscall(SYS_getpid) < 0; }\n`, "provider"],
    ["ordinary function pointer", `static int value(void) { return 0; }\nint main(void) { int (*volatile p)(void) = value; return p(); }\n`, "ok"],
    ["ordinary thread callback", `#include <pthread.h>\nstatic void *worker(void *arg) { return arg; }\nint main(void) { pthread_t thread; if (pthread_create(&thread, 0, worker, 0)) return 1; return pthread_join(thread, 0); }\n`, "ok"],
    ["ordinary assembly", `int main(void) { __asm__ volatile ("nop"); return 0; }\n`, "ok"],
  ] as const;

  for (const [name, text, outcome] of sources) test(`Preflight: ${name}`, async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-vfork-preflight-"));
    try {
      const tools = compilerTools();
      const plugin = await cachedPlugin(tools);
      const source = join(work, "source.c");
      const input = join(work, "source.ll");
      const output = join(work, "observed.ll");
      const inventoryPath = join(work, "inventory");
      const profilePath = join(work, "process-provider-effects.json");
      const profile = await Bun.file("tools/capture/llvm-observer/process-provider-effects.json").text();
      await writeFile(source, text);
      await writeFile(profilePath, profile);
      const compiled = spawnSync(tools.clang, ["-g", "-O0", "-S", "-emit-llvm", source, "-o", input], { encoding: "utf8", timeout: 30_000 });
      expect(compiled.status, `${name}: ${compiled.stderr}`).toBe(0);
      const transformed = spawnSync(tools.opt, ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-S", input, "-o", output], {
        encoding: "utf8", timeout: 30_000, env: {
          ...process.env, WL_OBSERVER_SOURCE: source, WL_OBSERVER_LANGUAGE: "c", WL_OBSERVER_MODE: "memory",
          WL_OBSERVER_INVENTORY: inventoryPath, WL_PROCESS_SUMMARY: profilePath,
          WL_PROCESS_SUMMARY_SHA256: createHash("sha256").update(profile).digest("hex"),
        },
      });
      if (outcome === "fatal") {
        expect(transformed.status === 0, name).toBe(false);
        expect(transformed.stderr, name).toContain("shared-address-space process creation");
        if (name === "direct vfork") expect(transformed.stderr).toMatch(/source\.c:\d+/);
      } else if (outcome === "ok") {
        expect(transformed.status, `${name}: ${transformed.stderr}`).toBe(0);
        expect(await Bun.file(inventoryPath).text(), name).toContain("WL_PROCESS_PROVIDER_SUMMARY ");
      } else {
        expect(transformed.status, `${name}: ${transformed.stderr}`).toBe(0);
        const inventory = await Bun.file(inventoryPath).text();
        expect(inventory, name).toContain("WL_PROCESS_PROVIDER_INCOMPLETE ");
        expect(inventory, name).not.toContain("WL_PROCESS_BOUNDARY_PROFILE");
        expect(inventory, name).toContain(outcome === "indirect" ? "unresolved indirect call" : "unverified external provider");
      }
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);
});
