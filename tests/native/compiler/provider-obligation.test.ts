// What: Checks that compiler provider obligations, callback tables, and failure closures verify strictly.
// Why: Exercises real compiled C IR and observer pass hooks to ensure unreviewed or forged provider summaries fail closed.
// Expected: Valid reviewed providers produce exact obligation receipts; unclosed, forged, or unsafe paths are rejected or marked incomplete.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compilerInventory } from "../../../tools/capture/llvm-observer/inventory";
import { buildCompilerObserver } from "../../../tools/capture/llvm-observer/build";
import { bridgeHeaders } from "../../../tools/capture/llvm-observer/source";
import type { BuildContext } from "../../../tools/capture/build/command";
import { cachedPlugin, compilerTools } from "../../fixtures/tools/observer/cache";
import { captureObserved } from "../../fixtures/tools/observer/capture";

const profilePath = "tools/capture/llvm-observer/process-provider-effects.json";
const marker = "WL_PROCESS_PROVIDER_OBLIGATION ";
const allocation = "#include <stdlib.h>\nint main(void) { void *p = malloc(8); free(p); return 0; }\n";

function incompleteReason(inventory: string, expectedVersion: 1 | 2): string {
  const lines = inventory.split("\n").filter((line) => line.startsWith("WL_PROCESS_PROVIDER_INCOMPLETE "));
  expect(lines).toHaveLength(1);
  expect(inventory).not.toContain("WL_PROCESS_PROVIDER_OBLIGATION ");
  expect(inventory).not.toContain("WL_PROCESS_PEER_OBLIGATION ");
  expect(inventory).not.toContain("WL_PROCESS_BOUNDARY_PROFILE");
  const parsed = JSON.parse(lines[0]!.slice("WL_PROCESS_PROVIDER_INCOMPLETE ".length)) as {
    version: number; summarySha256: string; reason: string;
  };
  expect(parsed.version).toBe(expectedVersion);
  return parsed.reason;
}

async function observe(source: string, options: { profile?: string; digest?: string } = {}) {
  const work = await mkdtemp(join(tmpdir(), "wl-provider-obligation-"));
  try {
    const tools = compilerTools();
    const plugin = await cachedPlugin(tools);
    const sourcePath = join(work, "source.c");
    const input = join(work, "source.ll");
    const output = join(work, "inventory");
    await writeFile(sourcePath, source);
    const built = spawnSync(tools.clang, ["-g", "-O0", "-fno-builtin", "-S", "-emit-llvm", sourcePath, "-o", input],
      { encoding: "utf8", timeout: 30_000 });
    expect(built.status, built.stderr).toBe(0);
    const env: NodeJS.ProcessEnv = {
      ...process.env, WL_OBSERVER_SOURCE: sourcePath, WL_OBSERVER_LANGUAGE: "c",
      WL_OBSERVER_MODE: "memory", WL_OBSERVER_INVENTORY: output,
    };
    delete env["WL_PROCESS_SUMMARY"];
    delete env["WL_PROCESS_SUMMARY_SHA256"];
    if (options.profile !== undefined) {
      const path = join(work, "profile.json");
      await writeFile(path, options.profile);
      env["WL_PROCESS_SUMMARY"] = path;
      env["WL_PROCESS_SUMMARY_SHA256"] = options.digest ?? createHash("sha256").update(options.profile).digest("hex");
    }
    const result = spawnSync(tools.opt, ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-disable-output", input],
      { encoding: "utf8", timeout: 30_000, env });
    return { result, inventory: result.status === 0 ? await readFile(output, "utf8") : "" };
  } finally { await rm(work, { recursive: true, force: true }); }
}

test("Capture stages provider profile", async () => {
  const { inventory, recording } = await captureObserved(allocation);
  expect(inventory.processProviderEvidence?.obligations.map(({ symbol }) => symbol)).toEqual(["malloc", "free"]);
  expect(recording.native?.envelope.compilerInventory?.processProviderEvidence).toEqual(inventory.processProviderEvidence);
}, 120_000);

test("Capture records incomplete closure for unreviewed provider", async () => {
  const { inventory, recording } = await captureObserved('#include <stdio.h>\nint main(void) { return puts("not reached") < 0; }\n');
  expect(inventory.processProviderEvidence).toBeUndefined();
  expect(inventory.processBoundaryProfiles).toBeUndefined();
  expect(inventory.processBoundaryProfilesV2).toBeUndefined();
  expect(recording.native?.envelope.compilerInventory?.processProviderEvidence).toBeUndefined();
}, 120_000);

test("Allocation provider obligations", async () => {
  const profile = await readFile(profilePath, "utf8");
  const { result, inventory } = await observe(allocation, { profile });
  expect(result.status, result.stderr).toBe(0);
  const rows = inventory.split("\n").filter((line) => line.startsWith(marker))
    .map((line) => JSON.parse(line.slice(marker.length)) as Record<string, unknown>);
  expect(rows.map((row) => row["symbol"])).toEqual(["malloc", "free"]);
  expect(new Set(rows.map((row) => row["siteId"])).size).toBe(2);
  for (const row of rows) expect(row).toMatchObject({
    version: 1, language: "c", callKind: "direct",
    sourceSha256: createHash("sha256").update(allocation).digest("hex"),
    summarySha256: createHash("sha256").update(profile).digest("hex"),
    inventorySha256: null, effect: "none", abi: "sysv-amd64", callbacks: [], locationSource: "compiled-unit",
  });
  expect(inventory).not.toContain("WL_PROCESS_BOUNDARY_PROFILE");
  expect(compilerInventory(inventory, "c", createHash("sha256").update(profile).digest("hex"))
    .processProviderEvidence?.obligations.map(({ symbol }) => symbol)).toEqual(["malloc", "free"]);
}, 120_000);

test("Thread callback and immutable callback table obligations", async () => {
  const profile = await readFile(profilePath, "utf8");
  const directSource = "#include <pthread.h>\nstatic void *worker(void *p) { return p; }\n" +
    "int main(void) { pthread_t t; if (pthread_create(&t, 0, worker, 0)) return 1; return pthread_join(t, 0); }\n";
  const direct = await observe(directSource, { profile });
  expect(direct.result.status, direct.result.stderr).toBe(0);
  const directRows = direct.inventory.split("\n").filter((line) => line.startsWith(marker))
    .map((line) => JSON.parse(line.slice(marker.length)) as Record<string, unknown>);
  expect(directRows.map((row) => row["symbol"])).toEqual(["pthread_create", "pthread_join"]);
  expect(directRows[0]).toMatchObject({ callbacks: [{ argument: 2, dispatch: "direct", targets: ["worker"] }] });

  const tableSource = `#include <pthread.h>
static void *worker(void *p) { return p; }
struct callbacks { char prefix[24]; void *(*run)(void *); };
static const struct callbacks table = {{0}, worker};
int main(void) { pthread_t thread; return pthread_create(&thread, 0, table.run, 0); }
`;
  const table = await observe(tableSource, { profile });
  expect(table.result.status, table.result.stderr).toBe(0);
  const evidence = compilerInventory(table.inventory, "c", createHash("sha256").update(profile).digest("hex"))
    .processProviderEvidence;
  expect(evidence?.obligations).toMatchObject([{ symbol: "pthread_create", callbacks: [{ argument: 2, targets: ["worker"] }] }]);
}, 120_000);

test("Unclosed callback tables and unsafe callback effects", async () => {
  const profile = await readFile(profilePath, "utf8");
  const unclosedSources = [
    `#include <pthread.h>
static void *worker(void *p) { return p; }
struct callbacks { char prefix[24]; void *(*run)(void *); };
static struct callbacks table = {{0}, worker};
int main(void) { pthread_t thread; return pthread_create(&thread, 0, table.run, 0); }
`,
    `#include <pthread.h>
static void *worker(void *p) { return p; }
static void *(*const table[2])(void *) = {worker, worker};
int main(int argc, char **argv) { (void)argv; pthread_t thread; return pthread_create(&thread, 0, table[argc & 1], 0); }
`,
    `#include <pthread.h>
static void *worker(void *p) { return p; }
struct callbacks { char prefix[24]; void *(*run)(void *); };
static const struct callbacks table = {{0}, worker};
int main(void) { pthread_t thread; return pthread_create(&thread, 0, table.run, (void *)&table); }
`,
  ];
  for (const source of unclosedSources) {
    const { result, inventory } = await observe(source, { profile });
    expect(result.status, result.stderr).toBe(0);
    expect(incompleteReason(inventory, 1)).toContain("unresolved callback target");
  }
  const unsafeSource = `#define _GNU_SOURCE
#include <pthread.h>
#include <unistd.h>
static void *worker(void *p) { if (p) vfork(); return p; }
static void *(*const table[1])(void *) = {worker};
int main(void) { pthread_t thread; return pthread_create(&thread, 0, table[0], 0); }
`;
  const unsafe = await observe(unsafeSource, { profile });
  expect(unsafe.result.status === 0, unsafe.result.stderr).toBe(false);
  expect(unsafe.result.stderr).toContain("shared-address-space process creation");
}, 120_000);

test("Fixed ABI provider closure and termination obligations", async () => {
  const profile = await readFile(profilePath, "utf8");
  const source = `#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>
static pthread_mutex_t mutex;
static void *worker(void *p) {
  void *allocation = calloc(1, 8);
  free(allocation);
  pthread_mutex_lock(&mutex);
  pthread_mutex_unlock(&mutex);
  return p;
}
int main(void) {
  pthread_mutexattr_t attr;
  pthread_barrier_t barrier;
  pthread_t thread;
  pthread_mutexattr_init(&attr);
  pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK);
  pthread_mutex_init(&mutex, &attr);
  pthread_mutexattr_destroy(&attr);
  pthread_barrier_init(&barrier, 0, 1);
  pthread_barrier_wait(&barrier);
  pthread_barrier_destroy(&barrier);
  pthread_create(&thread, 0, worker, 0);
  pthread_join(thread, 0);
  pthread_mutex_destroy(&mutex);
  return 0;
}
`;
  const { result, inventory } = await observe(source, { profile });
  expect(result.status, result.stderr).toBe(0);
  const evidence = compilerInventory(inventory, "c", createHash("sha256").update(profile).digest("hex"))
    .processProviderEvidence;
  expect(evidence?.obligations.map(({ symbol }) => symbol).sort()).toEqual([
    "calloc", "free", "pthread_barrier_destroy", "pthread_barrier_init", "pthread_barrier_wait", "pthread_create",
    "pthread_join", "pthread_mutex_destroy", "pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_unlock",
    "pthread_mutexattr_destroy", "pthread_mutexattr_init", "pthread_mutexattr_settype",
  ]);
  expect(evidence?.obligations.every(({ effect }) => effect === "none")).toBe(true);

  const term = await observe("#include <stdlib.h>\nint main(int n, char **v) { (void)v; if (n > 1) _Exit(9); return 0; }\n", { profile });
  expect(term.result.status, term.result.stderr).toBe(0);
  const termEvidence = compilerInventory(term.inventory, "c", createHash("sha256").update(profile).digest("hex")).processProviderEvidence;
  expect(termEvidence?.obligations).toMatchObject([{ symbol: "_Exit", effect: "terminate", arguments: ["scalar32"], returns: "void" }]);
}, 120_000);

test("Marks unreviewed, unresolved, and ABI-mismatched providers unclosed", async () => {
  const profile = await readFile(profilePath, "utf8");
  const cases = [
    { source: "#include <stdlib.h>\nint main(void) { abort(); }\n", reason: "process closure incomplete" },
    { source: "extern void *rust_peer(void *);\nint main(void) { return rust_peer(0) != 0; }\n", reason: "unverified external provider" },
    { source: "#include <pthread.h>\nextern void *rust_worker(void *);\nint main(void) { pthread_t t; return pthread_create(&t, 0, rust_worker, 0); }\n", reason: "unresolved callback target" },
    { source: "extern void *calloc(int, int);\nint main(void) { return calloc(1, 8) == 0; }\n", reason: "provider ABI mismatch" },
  ];
  for (const { source, reason } of cases) {
    const { result, inventory } = await observe(source, { profile });
    expect(result.status, result.stderr).toBe(0);
    expect(incompleteReason(inventory, 1)).toContain(reason);
  }
}, 120_000);

test("Forged profile is rejected and absent profile stays unclosed", async () => {
  const profile = await readFile(profilePath, "utf8");
  const absent = await observe(allocation, {});
  expect(absent.result.status, absent.result.stderr).toBe(0);
  expect(absent.inventory).not.toContain("WL_PROCESS_BOUNDARY_PROFILE");
  expect(absent.inventory).not.toContain("WL_PROCESS_PROVIDER_SUMMARY");
  for (const options of [{ profile, digest: "0".repeat(64) }, { profile: profile.replace("malloc", "mallox") }]) {
    const { result } = await observe(allocation, options);
    expect(result.status === 0, result.stderr).toBe(false);
  }
}, 120_000);

test("Worker builder retains C provider receipts", async () => {
  const work = await mkdtemp(join(tmpdir(), "wl-provider-builder-"));
  try {
    const profile = await readFile(profilePath, "utf8");
    const stagedProfile = join(work, "process-provider-effects.json");
    const assets = [
      ["native/recorder/witness.c", "witness.c"], ["native/recorder/witness-events.c", "witness-events.c"],
      ["native/recorder/witness-events-internal.h", "witness-events-internal.h"], ["native/recorder/witness.h", "witness.h"],
      ["native/recorder/libc-build-id.h", "libc-build-id.h"], ["native/recorder/transport.c", "transport.c"],
      ["native/recorder/transport.h", "transport.h"], ["native/generic/locks.c", "locks.c"], ["native/generic/lock-threads.c", "lock-threads.c"],
      ["native/generic/lock-barriers.c", "lock-barriers.c"], ["native/generic/locks-internal.h", "locks-internal.h"],
      ["native/generic/locks.h", "locks.h"], ["tools/capture/llvm-observer/native-bridge.c", "observer-bridge.c"],
      ...bridgeHeaders.map((name) => [`tools/capture/llvm-observer/${name}`, name] as const),
    ] as const;
    for (const [source, destination] of assets) {
      await mkdir(dirname(join(work, destination)), { recursive: true });
      await copyFile(source, join(work, destination));
    }
    await writeFile(join(work, "source.c"), allocation);
    await writeFile(stagedProfile, profile);
    const context: BuildContext = {
      root: work, scratch: work, host: "c", builds: [], guest: true,
      env: { PATH: process.env["PATH"] ?? "", HOME: work, TMPDIR: work, LANG: "C" }, interrupted: () => null,
    };
    const tools = compilerTools();
    const built = await buildCompilerObserver(context, { c: true, rust: false }, {
      ...tools, plugin: await cachedPlugin(tools), rustc: "rustc", sysroot: work,
      processSummary: { path: stagedProfile, sha256: createHash("sha256").update(profile).digest("hex") },
    });
    expect(built.inventory.processProviderEvidence?.obligations.map(({ symbol }) => symbol)).toEqual(["malloc", "free"]);
    expect(built.inventory.processBoundaryProfiles).toBeUndefined();
    expect(await Bun.file(built.executable).exists()).toBe(true);
  } finally { await rm(work, { recursive: true, force: true }); }
}, 120_000);

test("Mixed passes certify independent units but retain a direct peer obligation", async () => {
  const work = await mkdtemp(join(tmpdir(), "wl-mixed-boundaries-"));
  try {
    const tools = compilerTools();
    const plugin = await cachedPlugin(tools);
    const profile = join(work, "profile.json");
    await copyFile(profilePath, profile);
    const digest = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
    const rust = join(work, "source.rs");
    const c = join(work, "source.c");
    const rustIr = join(work, "rust.ll");
    const cIr = join(work, "c.ll");
    await writeFile(rust, '#[unsafe(no_mangle)] pub extern "C" fn identity(n: u32) -> u32 { n }\n');
    const built = spawnSync(process.env["RUSTC_NIGHTLY"] ?? "rustc", ["--edition=2024", "--crate-type=lib",
      "--emit=llvm-ir", "-Ccodegen-units=1", "-g", rust, "-o", rustIr], { encoding: "utf8", timeout: 30_000 });
    expect(built.status, built.stderr).toBe(0);
    for (const peer of [false, true]) {
      // The declaration alone introduces no call. Exercising it requires separate linker evidence
      await writeFile(c, `extern unsigned identity(unsigned); int main(void) { return ${peer ? "identity(0)" : "0"}; }\n`);
      const compiled = spawnSync(tools.clang, ["-g", "-O0", "-S", "-emit-llvm", c, "-o", cIr], { encoding: "utf8", timeout: 30_000 });
      expect(compiled.status, compiled.stderr).toBe(0);
      for (const [language, source, input, other] of [["c", c, cIr, rustIr], ["rust", rust, rustIr, cIr]] as const) {
        const output = join(work, language + ".inventory");
        const result = spawnSync(tools.opt, ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-disable-output", input], {
          encoding: "utf8", timeout: 30_000, env: { ...process.env, WL_OBSERVER_LANGUAGE: language, WL_OBSERVER_SOURCE: source,
            WL_OBSERVER_MODE: "memory", WL_OBSERVER_INVENTORY: output, WL_PROCESS_MIXED: "1", WL_OBSERVER_PEER_IR: other,
            WL_PROCESS_SUMMARY: profile, WL_PROCESS_SUMMARY_SHA256: await digest(profile),
            WL_PROCESS_UNIT_IR_SHA256: await digest(input), WL_PROCESS_PEER_IR_SHA256: await digest(other) },
        });
        expect(result.status, result.stderr).toBe(0);
        const inventory = await readFile(output, "utf8");
        expect(inventory.includes("WL_PROCESS_PROVIDER_BOUNDARIES ")).toBe(!peer);
        expect(inventory.includes("WL_PROCESS_PEER_OBLIGATION ")).toBe(peer && language === "c");
        expect(inventory).toContain("WL_PROCESS_PROVIDER_SUMMARY ");
      }
    }
  } finally { await rm(work, { recursive: true, force: true }); }
}, 120_000);
