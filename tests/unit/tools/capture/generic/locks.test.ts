// What: Tests generic lock probe planning, frozen wait snapshots, and C lock context.
// Why: Protects lock site planning, source edits, and frozen futex inspection invariants.
// Expected: Supported lock operations plan exact edits; unsupported or reserved cases fail closed.

import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Parser } from "web-tree-sitter";
import { parseNativeObservations } from "../../../../../src/core/journal/records";
import { type FrozenWaitSnapshot, matchesFutexRange, parseFutexWait } from "../../../../../src/core/wait/native/snapshot";
import { loadLanguages } from "../../../../../src/server/parsers/loader";
import { planGenericLockRoots, planGenericLocks } from "../../../../../tools/capture/generic/probes/locks";
import { applyEdits } from "../../../../../tools/capture/generic/source/edits";
import { freezeWaitSnapshot, readFrozenFutexWord, resumeWaitSnapshot } from "../../../../../tools/capture/generic/wait/snapshot";
import { extractEmbeddedUnits } from "../../../../fixtures/core/trace";

describe("Lock probes", () => {
  test("Maps lock sites in C-in-Rust and Rust-in-C samples", async () => {
    for (const [path, host] of [
      ["tests/fixtures/samples/CinRust/lock_order/lock_order.c", "c"],
      ["tests/fixtures/samples/RustInC/lock_order/lock_order.rs", "rust"],
    ] as const) {
      const text = await readFile(new URL(`../../../../../${path}`, import.meta.url), "utf8");
      const units = extractEmbeddedUnits(text, host).units;
      const plan = await planGenericLocks(units);
      expect(plan.sites.length).toBeGreaterThan(0);
      for (const site of plan.sites) {
        expect(units[site.language].slice(site.start, site.end).length).toBeGreaterThan(0);
        expect(site.id).toContain(String(site.start));
      }
    }
  });

  test("Plans mutex, barrier, pthread lifecycle, and Rust scoped thread edits", async () => {
    const c = `// 🦀 pthread_mutex_lock(&ignored)\n#include <pthread.h>
static pthread_mutex_t renamed = PTHREAD_MUTEX_INITIALIZER;
void f(pthread_barrier_t *b, pthread_t *t, void *(*w)(void *)) {
  pthread_mutex_lock(&renamed); pthread_mutex_unlock(&renamed);
  pthread_barrier_init(b, 0, 2); pthread_barrier_wait(b); pthread_barrier_destroy(b);
  pthread_create(t, 0, w, 0); pthread_join(*t, 0); pthread_detach(*t);
}`;
    const plan = await planGenericLocks({ c, rust: "" });
    expect(plan.sites.map((s) => s.kind)).toEqual([
      "lock-request", "lock-release", "barrier-init", "barrier-wait", "barrier-destroy",
      "thread-create", "join", "thread-detach",
    ]);
    expect(plan.edits.c.map((e) => e.text)).toEqual(expect.arrayContaining([
      "witness_mutex_lock_default", "witness_barrier_wait", "witness_thread_create", "witness_thread_join", "witness_thread_detach",
    ]));

    const rust = "use std::thread; fn main() { thread::scope(|s| { s.spawn(|| work()); }); } fn work() {}";
    const rustPlan = await planGenericLocks({ c: "", rust });
    expect(rustPlan.sites.map((s) => s.kind)).toEqual(["join", "thread-create"]);
    expect(rustPlan.edits.rust.some((e) => e.text.includes(".before_join()"))).toBe(true);
  });

  test("Condition waits leave signal ordering unproved", async () => {
    const c = `void wait(pthread_cond_t *c, pthread_mutex_t *m, struct timespec *limit) {
  pthread_cond_wait(c, m);
  pthread_cond_timedwait(c, m, limit);
  pthread_cond_clockwait(c, m, CLOCK_MONOTONIC, limit);
}`;
    const plan = await planGenericLocks({ c, rust: "" });
    for (const name of ["pthread_cond_wait", "pthread_cond_timedwait", "pthread_cond_clockwait"]) {
      expect(plan.limitations).toContain(`${name} does not establish signal ordering`);
    }
  });

  test("Flags unsupported/indirect operations, partial coverage, and shadowed scopes", async () => {
    const c = `#include <pthread.h>
#define TAKE(m) pthread_mutex_lock(m)
void f(pthread_cond_t *c, pthread_mutex_t *m) {
  int (*call)(pthread_mutex_t *) = pthread_mutex_unlock;
  pthread_mutex_timedlock(m, 0); pthread_cond_wait(c, m); TAKE(m); call(m);
}`;
    const rust = `use std::sync::Mutex; static M: Mutex<()> = Mutex::new(());
struct Inline; impl Inline { fn spawn<F: FnOnce()>(&self, f: F) { f(); } }
fn main() { let _g = M.lock().unwrap(); std::thread::scope(|s| { let s = Inline; s.spawn(|| ()); }); }`;
    const plan = await planGenericLocks({ c, rust });
    expect(plan.coverage).toBe("partial");
    expect(plan.limitations.some((l) => l.includes("pthread_mutex_timedlock"))).toBe(true);
    expect(plan.limitations.some((l) => l.includes("pthread_cond_wait"))).toBe(true);
    expect(plan.limitations.some((l) => l.includes("macro"))).toBe(true);
    expect(plan.limitations).toContain("Rust thread creation and join relationships are not qualified");
  });

  test("Rejects reserved identifiers, expired deadlines, and uses caller syntax trees", async () => {
    for (const units of [
      { c: "int __witnesslane_scope_0;", rust: "" },
      { c: "void witness_mutex_lock(void) {}", rust: "" },
      { c: "", rust: "fn __wl_rust_barrier_arrive() {}" },
      { c: "", rust: "fn f() { let r#__witnesslane_lock_wait_0 = 0; }" },
    ]) {
      await expect(planGenericLocks(units)).rejects.toThrow("Reserved instrumentation identifier");
    }
    await expect(planGenericLocks({ c: "int value;", rust: "" }, performance.now() - 1)).rejects.toThrow();

    const grammars = await loadLanguages();
    const parser = new Parser().setLanguage(grammars.c);
    const tree = parser.parse("void f(pthread_mutex_t *m) { pthread_mutex_lock(m); }");
    try {
      const plan = planGenericLockRoots({ c: tree!.rootNode });
      expect(plan.sites.map((s) => s.kind)).toEqual(["lock-request"]);
    } finally { tree?.delete(); parser.delete(); }
  });

  test("Plans mixed C wrapper contexts and skips opaque/stringified/shadowed wrappers", async () => {
    const c = `#include <pthread.h>
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
int checked(int value);
void f(pthread_t id) {
  checked(pthread_mutex_lock(&mutex));
  external(pthread_mutex_unlock(&mutex));
  pthread_mutex_trylock(&mutex);
  pthread_detach(id);
}
`;
    const plan = await planGenericLocks({ c, rust: "" });
    expect(applyEdits(c, plan.edits.c).text).toContain('checked(witness_mutex_lock_default(&mutex, "c-lock-request-');
    expect(applyEdits(c, plan.edits.c).text).toContain("external(pthread_mutex_unlock(&mutex));");
    expect(plan.limitations).toEqual([
      "Synchronization in opaque C call arguments is not observed",
      "Unsupported pthread_detach synchronization",
    ]);

    const strC = `#define STR(x) #x\nconst char *a = STR(pthread_mutex_lock(&mu));\n`;
    expect((await planGenericLocks({ c: strC, rust: "" })).sites).toEqual([]);
  });
});

describe("Frozen locks", () => {
  test.skipIf(process.platform !== "linux" || process.arch !== "x64")("Observes frozen self-lock", async () => {
    const runtime = fileURLToPath(new URL("../../../../../native/generic", import.meta.url));
    const recorder = fileURLToPath(new URL("../../../../../native/recorder", import.meta.url));
    const dir = await mkdtemp(join(tmpdir(), "witness-lock-frozen-"));
    let fd = -1;
    let snapshot: FrozenWaitSnapshot | null = null;
    let child: ReturnType<typeof spawn> | null = null;
    try {
      await copyFile(join(runtime, "locks.h"), join(dir, "locks.h"));
      await writeFile(join(dir, "main.c"), `#define _GNU_SOURCE
#include "locks.h"
static pthread_mutex_t lock;
int main(void) {
    pthread_mutexattr_t attr;
    if (pthread_mutexattr_init(&attr) || pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_NORMAL)) return 1;
    if (witness_mutex_init(&lock, &attr, "self-init") || pthread_mutexattr_destroy(&attr)) return 1;
    if (witness_mutex_lock(&lock, "self-own")) return 1;
    return witness_mutex_lock(&lock, "self-request");
}\n`);
      const binary = join(dir, "target");
      const compile = spawnSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-pthread", "-I", dir, "-I", recorder,
        join(runtime, "locks.c"), join(runtime, "lock-threads.c"), join(runtime, "lock-barriers.c"),
        join(recorder, "witness.c"), join(recorder, "witness-events.c"), "-DWITNESS_TRANSPORT_TEST_LEGACY",
        join(recorder, "transport.c"), join(dir, "main.c"), "-o", binary], { encoding: "utf8" });
      expect(compile.status, compile.stderr).toBe(0);
      const log = join(dir, "locks.jsonl");
      fd = openSync(log, "a");
      child = spawn(binary, [], { detached: true, stdio: ["ignore", "ignore", "pipe", "ignore", fd] });
      const pid = child.pid!;
      const signal = new AbortController();
      const deadline = Date.now() + 4000;
      let witnessed = false;
      while (Date.now() < deadline && !witnessed) {
        if (!readFileSync(log, "utf8").includes('"site":"self-request"')) { await Bun.sleep(5); continue; }
        snapshot = await freezeWaitSnapshot(pid, signal.signal);
        if (!snapshot) break;
        const obs = parseNativeObservations(readFileSync(log, "utf8"), new Set(["self-init", "self-own", "self-request"]));
        const lock = obs && [...obs.locks.values()][0];
        const thread = obs?.threads.get(`${pid}:${pid}`);
        const task = snapshot.tasks.find((item) => item.pid === pid && item.tid === pid);
        const wait = task && parseFutexWait(task.syscall, snapshot.architecture);
        const word = wait ? await readFrozenFutexWord(snapshot, pid, wait.address) : null;
        witnessed = Boolean(lock && thread && wait && thread.pending?.site === "self-request" &&
          lock.owner?.tid === pid && matchesFutexRange(wait, lock.address, lock.size, word));
        if (!witnessed) { resumeWaitSnapshot(snapshot); snapshot = null; await Bun.sleep(5); }
      }
      expect(witnessed).toBe(true);
    } finally {
      if (snapshot) resumeWaitSnapshot(snapshot);
      if (child?.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
        if (child.exitCode === null && child.signalCode === null) await new Promise<void>((r) => child!.once("exit", () => r()));
      }
      if (fd >= 0) closeSync(fd);
      await rm(dir, { recursive: true, force: true });
    }
  }, 8000);
});
