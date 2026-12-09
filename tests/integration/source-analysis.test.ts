// What: Tests source relationships, semantic calls, and resource sites (Source relationships, Semantic calls, Resource sites).
// Why: Verifies cross-module behavior for source relationships, semantic calls, and resource sites across real boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { Parser } from "web-tree-sitter";
import { projectGraph } from "../../src/core/graph/index";
import type { Language, SourceRegion } from "../../src/core/source/protocol";
import { findRelationships } from "../../src/core/source/relationships";
import { parseC } from "../../src/server/parsers/c";
import { parseSource } from "../../src/server/parsers/index";
import { loadLanguages } from "../../src/server/parsers/loader";
import { parseRust } from "../../src/server/parsers/rust";

describe("Source relationships & semantic calls", () => {
  async function inspect(language: Language, text: string, regions?: SourceRegion[]) {
    const grammars = await loadLanguages();
    const parser = new Parser();
    parser.setLanguage(grammars[language]);
    const tree = parser.parse(text)!;
    try {
      const parsed = language === "c" ? parseC(tree.rootNode, text) : parseRust(tree.rootNode, text);
      const region: SourceRegion = { id: "source", language, context: "source", status: "resolved", buildParticipation: "source",
        range: { start: 0, end: text.length, startLine: 1, endLine: text.split("\n").length }, evidence: "source" };
      return { ...parsed, relationships: findRelationships(parsed.functions, parsed.calls, parsed.parameters, parsed.scopes, regions ?? [region]) };
    } finally { tree.delete(); parser.delete(); }
  }

  test("Resolves C and Rust direct, indirect, macro, nested, conditional, and module-scoped calls", async () => {
    const cRes = await inspect("c", `void known(void) {}\n#define masked() known()\nvoid run(void (*ptr)(void)) { known(); ptr(); masked(); unknown();\n#if F\n  known();\n#endif\n}\n`);
    expect(cRes.relationships).toContainEqual(expect.objectContaining({ kind: "direct-call", symbol: "known", status: "source" }));
    expect(cRes.relationships).toContainEqual(expect.objectContaining({ kind: "direct-call", symbol: "known", status: "candidate" }));
    expect(cRes.relationships).toContainEqual(expect.objectContaining({ kind: "unresolved-indirect", symbol: "ptr" }));
    expect(cRes.relationships).toContainEqual(expect.objectContaining({ kind: "unresolved-indirect", symbol: "masked" }));
    expect(cRes.relationships).toContainEqual(expect.objectContaining({ kind: "direct-call", symbol: "unknown", status: "unresolved" }));

    const rustNested = await inspect("rust", "mod child { fn work() {} fn outer() { fn inner() { work(); } } }\n");
    expect(rustNested.relationships).toContainEqual(expect.objectContaining({ kind: "direct-call", symbol: "work", status: "source" }));
    const rustIsolated = await inspect("rust", "fn work() {}\nmod child { fn run() { work(); } }\n");
    expect(rustIsolated.relationships).toContainEqual(expect.objectContaining({ kind: "direct-call", symbol: "work", toId: null }));

    const asyncRes = await inspect("rust", "fn work() {}\nfn main() { let _c = || { work(); }; let _f = async { work(); }; work(); }\n");
    expect(asyncRes.relationships.filter((i) => i.kind === "direct-call" && i.symbol === "work")).toHaveLength(2);
    expect(asyncRes.resolutionDiagnostics.some((i) => /async/i.test(i.message))).toBe(true);
  });

  test("Separates call forms, links foreign callbacks, binds pointer arguments, and bounds output", async () => {
    const forms = await parseSource("fn direct() {}\nfn run(cb: fn(), p: *mut u32) { direct(); cb(); p.read_volatile(); std::thread::spawn(|| direct()); make!(); }");
    const find = (sym: string) => forms.relationships.find((i) => i.callerId && i.symbol === sym)!;
    expect(find("direct")).toMatchObject({ callForm: "identifier", resolution: "resolved" });
    expect(find("p.read_volatile")).toMatchObject({ callForm: "method", receiver: "p", method: "read_volatile" });
    expect(find("std::thread::spawn")).toMatchObject({ callForm: "qualified", path: "std::thread::spawn" });
    expect(find("make")).toMatchObject({ callForm: "macro", resolution: "unresolved" });

    const ptrText = `extern void bridge(unsigned *p);\nunsigned first;\nvoid run(void) { bridge(&first); bridge(first); }\n/*\n#[unsafe(no_mangle)]\npub unsafe extern "C" fn bridge(counter: *mut u32) { counter.read_volatile(); }\n*/`;
    const ptrFacts = await parseSource(ptrText);
    expect(ptrFacts.bindings).toHaveLength(1);
    expect(ptrText.slice(ptrFacts.bindings[0]!.range.start, ptrFacts.bindings[0]!.range.end)).toBe("&first");

    const trunc = await inspect("c", `void run(void) { ${"unknown(); ".repeat(2050)} }`);
    expect(trunc.calls).toHaveLength(2048);
    expect(trunc.callsTruncated).toBe(true);

    const decls = Array.from({ length: 520 }, (_, i) => `int item${i};`).join("\n");
    const capped = await parseSource(`${decls}\nvoid run(void) { item0++; }`);
    expect(capped.resources).toHaveLength(512);
    expect(capped.detection.status).toBe("partial");
  });
});

describe("Resource sites", () => {
  test("Models C and Rust resource accesses, atomics, parenthesized lvalues, and pointer dereferences", async () => {
    const c = await parseSource(`#include <stdint.h>\n#include <pthread.h>\n#include <stdatomic.h>
static volatile uint32_t completed;
static pthread_mutex_t gate;
static _Atomic uint32_t tally;
void worker(uint32_t *target) {
  ((completed)) = *target; ++completed; pthread_mutex_lock(&gate);
  { int completed = 1; completed++; }
  atomic_store_explicit(&tally, atomic_load(&tally), memory_order_relaxed);
}`);
    const completed = c.resources.find((i) => i.name === "completed")!;
    expect(c.accesses.filter((i) => i.resourceId === completed.id).map((i) => i.kind)).toEqual(["write", "read-write"]);
    expect(c.accesses.some((i) => i.kind === "lock")).toBe(true);
    expect(c.accesses.filter((i) => i.kind === "atomic-load" || i.kind === "atomic-store")).toHaveLength(2);

    const rust = await parseSource(`use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Barrier, Mutex};
static VALUE: AtomicU32 = AtomicU32::new(0);
static GATE: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(2);
unsafe fn worker(pointer: *mut u32) {
  VALUE.load(Ordering::Relaxed); VALUE.store(1, Ordering::Relaxed);
  GATE.lock(); READY.wait();
  pointer.read_volatile(); pointer.write_volatile(2);
  *pointer = 3; *pointer += 1;
}`);
    expect(rust.accesses.map((s) => s.kind)).toEqual([
      "atomic-load", "atomic-store", "lock", "wait", "volatile-read", "volatile-write", "write", "read-write",
    ]);
  });

  test("Excludes shadowed, wildcard, macro, conditional, unevaluated, and branch-rebound accesses", async () => {
    for (const source of [
      "static int value; void use_it(int *p); void run(void) { use_it(&((value))); (void)sizeof(value + 1); }",
      "static int count;\n#define count 2\nint worker(void) { return count; }",
      "#if FEATURE\n#include <pthread.h>\n#endif\nstatic pthread_mutex_t gate; void w(void) { pthread_mutex_lock(&gate); }",
      'extern crate fake as std;\nuse std::sync::Mutex;\nstatic GATE: Mutex<()> = Mutex::new(());\nfn w() { GATE.lock(); }',
      "struct u32; static VALUE: u32 = u32; fn w() { let _v = VALUE; }",
    ]) {
      const facts = await parseSource(source);
      expect(facts.accesses).toEqual([]);
    }

    const branchText = `unsafe fn inspect(ptr: *const u32) {
      let other = 7u32;
      if let Some(ptr) = Some(&other as *const u32) { ptr.read_volatile(); } else { ptr.read_volatile(); }
      match Some(ptr) { Some(ptr) => { ptr.read_volatile(); }, _ => { ptr.read_volatile(); } }
    }`;
    const branchFacts = await parseSource(branchText);
    expect(branchFacts.accesses.filter((i) => i.kind === "volatile-read")).toHaveLength(2);

    const generic = await parseSource("#include <stdatomic.h>\nstatic _Atomic unsigned v;\nint run(void) { return _Generic(atomic_load(&v), unsigned: atomic_load(&v), default: 0); }\n");
    const loads = generic.accesses.filter((i) => i.kind === "atomic-load");
    expect(loads).toHaveLength(1);
    expect(loads[0]!.conditional).toBe(true);
  });

  test("Projects resource graph nodes and access edges for lost_update samples", async () => {
    for (const path of ["tests/fixtures/samples/CinRust/lost_update/lost_update.c", "tests/fixtures/samples/RustInC/lost_update/lost_update.rs"]) {
      const facts = await parseSource(await Bun.file(path).text());
      const graph = projectGraph(facts);
      for (const name of ["completed", "snapshots"]) {
        const resource = facts.resources.find((i) => i.name.toLowerCase() === name)!;
        expect(graph.nodes.some((n) => n.evidence[0]!.id === resource.id)).toBe(true);
        expect(graph.edges.some((e) => e.kind === "access" && e.to.nodeId === `resource:${resource.id}`)).toBe(true);
      }
    }
  });
});
