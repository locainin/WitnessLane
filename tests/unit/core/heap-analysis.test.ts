// What: Tests heap ownership, UAF, double-free, invalid-free, overlap, and layout consistency analysis.
// Why: Protects src/core/heap/analyze, overlap, and order invariants without external services.
// Expected: Valid heap histories classify exact findings; overlapping, malformed, or unordered evidence fails closed.

import { describe, expect, test } from "bun:test";
import { analyzeHeapEvidence } from "../../../src/core/heap/analyze";
import type { HeapEvidence, HeapRuleId } from "../../../src/core/heap/evidence";

describe("Heap analysis", () => {
  const alloc = (id = "a1", address = "4096", sequence = "1", size = "16", threadId = "t1"): HeapEvidence["events"][number] => ({
    id: `alloc-${id}`, threadId, sequence, segment: `${threadId}-s1`, siteId: `site-${id}`,
    kind: "heapallocate", heap: { allocationId: id, address, size, allocator: "c-malloc" },
  });
  const release = (id: string, allocationId: string | null, address: string, sequence: string, threadId = "t1"): HeapEvidence["events"][number] => ({
    id, threadId, sequence, segment: `${threadId}-s1`, siteId: `site-${id}`,
    kind: "heapfreeattempt", heap: { allocationId, address, allocator: "c-malloc" },
  });
  const done = (id: string, attemptId: string, sequence: string, threadId = "t1"): HeapEvidence["events"][number] => ({
    id, threadId, sequence, segment: `${threadId}-s1`, siteId: `site-${attemptId}`, kind: "heapfreecomplete", heap: { attemptId },
  });
  const access = (id: string, allocationId: string | null, address: string, sequence: string, threadId = "t1"): HeapEvidence["events"][number] => ({
    id, threadId, sequence, segment: `${threadId}-s1`, siteId: `site-${id}`, kind: "heapaccess",
    heap: { allocationId, address, widthBytes: 8, mode: "read", atomicity: "non-atomic", phase: "before" },
  });
  const ev = (events: HeapEvidence["events"], edges: HeapEvidence["edges"] = []): HeapEvidence => ({
    runId: "run-1", coverage: { allocations: true, deallocations: true, accesses: true, provenance: true, ordering: true }, events, edges,
  });
  const rule = (input: HeapEvidence, id: HeapRuleId) => analyzeHeapEvidence(input).rules.find((i) => i.rule === id)!;

  test("Detects UAF, double-free, interior/one-past/stack/allocator/layout invalid-free, and allows null free", () => {
    const uaf = ev([alloc(), release("free", "a1", "4096", "2"), done("done", "free", "3"), access("use", "a1", "4096", "4")]);
    expect(rule(uaf, "heap-use-after-free")).toMatchObject({
      status: "findings",
      findings: [{ allocationId: "a1", releaseEventId: "free", attemptEventId: "use" }],
    });

    const dbl = ev([alloc(), release("first", "a1", "4096", "2"), done("done", "first", "3"), release("second", "a1", "4096", "4")]);
    expect(rule(dbl, "double-free").findings[0]).toMatchObject({ allocationId: "a1", releaseEventId: "first", attemptEventId: "second" });
    expect(rule(dbl, "invalid-free").findings).toHaveLength(0);

    expect(rule(ev([alloc(), release("inner", "a1", "4104", "2")]), "invalid-free").findings[0]?.reasons).toContain("interior-pointer");
    expect(rule(ev([alloc(), release("end", "a1", "4112", "2")]), "invalid-free").findings[0]?.reasons).toEqual(["non-base-pointer"]);
    expect(rule(ev([release("null", null, "0", "1")]), "invalid-free").status).toBe("no-witness");

    const stack = release("stack", null, "8192", "1");
    if (stack.kind === "heapfreeattempt") stack.heap.provenance = "stack";
    expect(rule(ev([stack]), "invalid-free").findings[0]?.reasons).toEqual(["stack-pointer"]);

    const a = alloc(); const wrong = release("wrong", "a1", "4096", "2");
    if (a.kind === "heapallocate" && wrong.kind === "heapfreeattempt") {
      a.heap.layout = { size: "16", alignment: "8" };
      wrong.heap.layout = { size: "16", alignment: "4" };
      wrong.heap.allocator = "other-allocator";
    }
    const mismatched = rule(ev([a, wrong]), "invalid-free").findings[0]?.reasons ?? [];
    expect(mismatched).toEqual(expect.arrayContaining(["allocator-mismatch", "layout-mismatch"]));

    // Safe local access before release vs uncertain access during release
    expect(rule(ev([alloc(), access("ok", "a1", "4096", "2"), release("free", "a1", "4096", "3"), done("done", "free", "4")]), "heap-use-after-free"))
      .toMatchObject({ status: "no-witness", findings: [], evaluated: 1 });
    expect(rule(ev([alloc(), release("free", "a1", "4096", "2"), access("mid", "a1", "4096", "3"), done("done", "free", "4")]), "heap-use-after-free"))
      .toMatchObject({ status: "incomplete", findings: [] });
  });

  test("Separates reused generations across threads and handles realloc outcomes", () => {
    const first = alloc("a1", "4096", "1");
    const f1 = release("first", "a1", "4096", "1", "w1");
    const d1 = done("done", "first", "2", "w1");
    const second = alloc("a2", "4096", "2");
    const stale = access("stale", "a1", "4096", "1", "w2");
    const valid = access("valid", "a2", "4096", "2", "w2");
    const again = release("again", "a1", "4096", "3", "w2");
    const cross = ev([first, f1, d1, second, stale, valid, again], [
      { beforeId: first.id, afterId: f1.id, kind: "join", evidence: ["h1"] },
      { beforeId: d1.id, afterId: second.id, kind: "join", evidence: ["j1"] },
      { beforeId: second.id, afterId: stale.id, kind: "join", evidence: ["h2"] },
    ]);
    expect(rule(cross, "heap-use-after-free").findings).toMatchObject([{ allocationId: "a1", attemptEventId: "stale" }]);
    expect(rule(cross, "double-free").findings).toMatchObject([{ allocationId: "a1", attemptEventId: "again" }]);
    cross.edges.splice(1, 1);
    expect(rule(cross, "heap-use-after-free").findings).toEqual([]);

    // Realloc: released=false keeps generation live; released=true retires it; missing released is invalid
    const rAttempt = release("resize", "a1", "4096", "2");
    const rDone = done("rdone", "resize", "3");
    if (rAttempt.kind === "heapfreeattempt" && rDone.kind === "heapfreecomplete") {
      rAttempt.heap.operation = "realloc";
      rDone.heap.released = false;
    }
    expect(rule(ev([alloc(), rAttempt, rDone, access("use", "a1", "4096", "4")]), "heap-use-after-free"))
      .toMatchObject({ status: "no-witness", findings: [] });
    if (rDone.kind === "heapfreecomplete") rDone.heap.released = true;
    expect(rule(ev([alloc(), rAttempt, rDone, alloc("a2", "4096", "4"), access("stale", "a1", "4096", "5")]), "heap-use-after-free")
      .findings.map((f) => f.attemptEventId)).toEqual(["stale"]);
    if (rDone.kind === "heapfreecomplete") delete rDone.heap.released;
    expect(rule(ev([alloc(), rAttempt, rDone]), "invalid-free").status).toBe("invalid");
  });

  test("Requires completed releases, valid ordering, and Rust layouts, while retaining partial positive witnesses", () => {
    expect(rule(ev([alloc(), release("free", "a1", "4096", "2"), access("use", "a1", "4096", "3")]), "heap-use-after-free"))
      .toMatchObject({ status: "incomplete", findings: [] });
    expect(rule(ev([alloc(), release("first", "a1", "4096", "2"), release("second", "a1", "4096", "3")]), "double-free"))
      .toMatchObject({ status: "incomplete", findings: [] });

    // Unordered cross-thread use is withheld until ordered by join
    const crossUse = ev([alloc(), release("free", "a1", "4096", "2"), done("done", "free", "3"), access("other", "a1", "4096", "1", "t2")]);
    expect(rule(crossUse, "heap-use-after-free")).toMatchObject({ status: "incomplete", findings: [] });
    crossUse.edges.push({ beforeId: "done", afterId: "other", kind: "join", evidence: ["join"] });
    expect(rule(crossUse, "heap-use-after-free").findings).toHaveLength(1);

    // Rust allocator requires layout
    const ra = alloc(); const rf = release("rf", "a1", "4096", "2");
    if (ra.kind === "heapallocate" && rf.kind === "heapfreeattempt") ra.heap.allocator = rf.heap.allocator = "rust-global";
    expect(rule(ev([ra, rf, done("rd", "rf", "3"), access("ru", "a1", "4096", "4")]), "heap-use-after-free"))
      .toMatchObject({ status: "incomplete", findings: [] });

    // Missing access coverage still retains positive witness as incomplete
    const partial = ev([alloc(), release("free", "a1", "4096", "2"), done("done", "free", "3"), access("use", "a1", "4096", "4")]);
    partial.coverage.accesses = false;
    expect(rule(partial, "heap-use-after-free")).toMatchObject({ status: "incomplete", findings: [{ attemptEventId: "use" }] });
  });

  test("Rejects overlapping live ranges, cyclic generations, impossible layouts, and malformed inputs", () => {
    // Overlapping live ranges fail closed
    const overlap = ev([alloc("a", "4096", "1"), alloc("b", "4104", "2"), release("free", "a", "4096", "3"),
      done("done", "free", "4"), access("use", "a", "4096", "5")]);
    expect(analyzeHeapEvidence(overlap).rules.every((r) => r.status === "invalid" && r.findings.length === 0)).toBe(true);

    // Forced three-generation cycle is invalid; without edges it is unresolved incomplete
    const cycle = ev([
      alloc("a", "4096", "1", "8", "t1"), release("fa", "a", "4096", "2", "t1"),
      alloc("b", "4096", "1", "8", "t2"), release("fb", "b", "4096", "2", "t2"),
      alloc("c", "4096", "1", "8", "t3"), release("fc", "c", "4096", "2", "t3"),
    ], [
      { beforeId: "alloc-c", afterId: "fb", kind: "join", evidence: ["e1"] },
      { beforeId: "alloc-a", afterId: "fc", kind: "join", evidence: ["e2"] },
      { beforeId: "alloc-b", afterId: "fa", kind: "join", evidence: ["e3"] },
    ]);
    expect(analyzeHeapEvidence(cycle).rules.every((r) => r.status === "invalid")).toBe(true);
    cycle.edges = [];
    expect(rule(cycle, "invalid-free")).toMatchObject({ status: "incomplete", reason: expect.stringMatching(/overlap.*unresolved/i) });

    // Impossible Rust layout (unaligned or rounded size > isize::MAX)
    for (const [address, size, alignment] of [["4097", "8", "8"], ["4096", "9223372036854775807", "2"]] as const) {
      const a = alloc("a", address, "1", size);
      if (a.kind === "heapallocate") { a.heap.allocator = "rust-global"; a.heap.layout = { size, alignment }; }
      expect(analyzeHeapEvidence(ev([a])).rules.every((r) => r.status === "invalid")).toBe(true);
    }

    // Zero address, overflow address, cyclic order, mismatched completion site, and oversized history
    expect(rule(ev([alloc("a1", "0")]), "heap-use-after-free").status).toBe("invalid");
    expect(rule(ev([alloc("a1", "18446744073709551615")]), "heap-use-after-free").status).toBe("invalid");
    expect(rule(ev([alloc(), release("free", "a1", "4096", "2")], [{ beforeId: "free", afterId: "alloc-a1", kind: "join", evidence: ["j"] }]), "double-free").status).toBe("invalid");
    const badDone = done("done", "free", "3"); badDone.siteId = "site-other";
    expect(rule(ev([alloc(), release("free", "a1", "4096", "2"), badDone, access("use", "a1", "4096", "4")]), "heap-use-after-free").status).toBe("invalid");

    // Ordering edge bound and finding presentation limit
    const manyEdges = ev([alloc()], Array.from({ length: 8193 }, () => ({ beforeId: "alloc-a1", afterId: "other", kind: "join", evidence: ["j"] })));
    expect(rule(manyEdges, "heap-use-after-free")).toMatchObject({ status: "incomplete", reason: expect.stringMatching(/ordering edge bound/i) });
    const manyUses = ev([alloc(), release("free", "a1", "4096", "2"), done("done", "free", "3"),
      ...Array.from({ length: 1025 }, (_, i) => access(`use-${i}`, "a1", "4096", String(i + 4)))]);
    manyUses.coverage.accesses = false;
    const capped = rule(manyUses, "heap-use-after-free");
    expect(capped.findings).toHaveLength(1024);
    expect(capped.reason).toMatch(/finding limit/i);
  });
});
