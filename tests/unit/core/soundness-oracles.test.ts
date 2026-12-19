// What: Regression locks and independent oracles for authority consistency, raw-row caching, atomic fixpoint convergence, vector-clock reachability, and order-independent double-free.
// Why: Locks root-cause soundness fixes against silent regressions without relying on external binaries.
// Expected: Every invariant fails closed on contradictory/exhausted inputs and matches independent graph oracles.

import { describe, expect, test } from "bun:test";
import { assessLocalWitnessAuthority } from "../../../src/core/coverage/process-boundary";
import { candidateOrderingGraph } from "../../../src/core/ordering/candidates";
import { analyzeHeapEvidence } from "../../../src/core/heap/analyze";
import type { HeapEvidence } from "../../../src/core/heap/evidence";
import { clockPrecedes } from "../../../src/core/race/native/coherence";
import { inferAtomicSyncEdges, runAtomicSyncFixpoint } from "../../../src/core/race/recorded/runtime/atomic-sync";
import { addEdge, computeClocks } from "../../../src/core/race/recorded/runtime/clock-graph";
import { readRecording } from "../../../src/core/recording";
import { decodeRawRows } from "../../../src/core/recording/raw-rows";
import type { ValidatedNativeTrace } from "../../../src/core/recording/native";
import { addFixtureProcessProof, emptyNativeFixture } from "../../fixtures/core/native";
import { canonical, digest, event, fixture, open, range } from "../../fixtures/core/trace";

async function atomicTrace(events: ReturnType<typeof event>[]) {
  const bundle = await fixture();
  bundle.siteMap = [
    { id: "s1", sourceId: "source", range: range(0, 1), original: null, language: "c", label: "atomic", callableId: null, resourceId: null },
  ];
  bundle.instrumentation.siteMapHash = await digest(canonical(bundle.siteMap));
  bundle.callables = [];
  bundle.calls = [];
  bundle.relations = [];
  bundle.resources = [];
  bundle.resourceInstances = [];
  bundle.coverage.eventKinds = ["threadstart", "threadend", "valuewrite", "valueread", "atomicrmw", "atomiccompareexchange", "atomicfence"];
  bundle.threads.push({ id: "t3", nativeId: "300" });
  bundle.events = events;
  return open(bundle);
}

function makeGraphFromTrace(trace: Awaited<ReturnType<typeof open>>) {
  const nodes = new Map<string, { readonly thread: string }>();
  const threadIndex = new Map<string, number>();
  const edges = new Map<string, Set<string>>();
  const byThread = new Map<string, string[]>();
  for (const ev of trace.orderedEvents) {
    if (!threadIndex.has(ev.threadId)) threadIndex.set(ev.threadId, threadIndex.size);
    nodes.set(ev.id, { thread: ev.threadId });
    const list = byThread.get(ev.threadId) ?? [];
    if (list.length > 0) addEdge(edges, list.at(-1)!, ev.id);
    list.push(ev.id);
    byThread.set(ev.threadId, list);
  }
  return { nodes, threadIndex, edges };
}

describe("Authority and raw-row soundness locks", () => {
  test("Inconsistent semantic build proof is never bypassed by supervisedBuildBound", async () => {
    const clean = { text: "", truncated: false };
    const base = { ...(await emptyNativeFixture()), rawChannels: { events: clean, native: clean, failedChecks: clean } };
    await addFixtureProcessProof(base);
    const rec = await readRecording(JSON.stringify(base), "supervised");
    const trace = rec.timeline! as ValidatedNativeTrace;
    const inconsistent: ValidatedNativeTrace = { ...trace, semanticConsistency: "inconsistent" };
    const local = assessLocalWitnessAuthority(rec.native!.envelope, inconsistent);
    expect(local.qualified).toBe(false);
    expect(local.reasons).toContain("inconsistent-build-proof");
  });

  test("decodeRawRows caches truncated and untruncated prefix modes independently", () => {
    const channel: { text: string; truncated: boolean } = { text: '{"ok":1}\n', truncated: false };
    const first = decodeRawRows(channel, "prefix");
    expect(first.mode).toBe("complete");
    channel.truncated = true;
    const second = decodeRawRows(channel, "prefix");
    expect(second.mode).toBe("prefix");
    channel.truncated = false;
    const third = decodeRawRows(channel, "prefix");
    expect(third.mode).toBe("complete");
  });
});

describe("Atomic fixpoint convergence and C11/C++20 release-sequence soundness", () => {
  test("Uses fence endpoints without ordering intervening operations", async () => {
    const loc = { address: "4096", widthBytes: 4, phase: "after", atomicity: "atomic" } as const;
    for (const release of [true, false]) for (const acquire of [true, false]) {
      const trace = await atomicTrace([
        event("init", "t1", "1", "1", "valuewrite", "s1", null, { value: "0", memory: { ...loc, order: "relaxed" } }),
        event("publish", "t1", "2", "2", "atomicfence", "s1", null, { fenceOrder: "release" }),
        event("store", "t1", "3", "3", "valuewrite", "s1", null, { value: "1", memory: { ...loc, order: release ? "release" : "relaxed" } }),
        event("load", "t2", "1", "4", "valueread", "s1", null, { value: "1", memory: { ...loc, order: acquire ? "acquire" : "relaxed" } }),
        event("consume", "t2", "2", "5", "atomicfence", "s1", null, { fenceOrder: "acquire" }),
      ]);
      const g = makeGraphFromTrace(trace);
      const before = computeClocks(g.nodes, g.threadIndex, g.edges)!;
      // The flag might already have held 1 before observation
      expect(inferAtomicSyncEdges(trace, before, false)).toBeNull();
      addEdge(g.edges, "init", "load");
      const result = runAtomicSyncFixpoint(trace, g.nodes, g.threadIndex, g.edges, false);
      if (result.kind !== "converged") throw new Error(result.kind);
      expect(result.edges).toEqual([[release ? "store" : "publish", acquire ? "load" : "consume"]]);
      expect(clockPrecedes(result.clocks.get("store")!, result.clocks.get("load")!)).toBe(release && acquire);
    }
  });

  test("Rejects competing fence publications and ignores a fence after the write", async () => {
    const loc = { address: "4096", widthBytes: 4, phase: "after", atomicity: "atomic" } as const;
    const write = { value: "5", memory: { ...loc, order: "relaxed" } } as const;
    const entries = [
      event("init", "t1", "1", "1", "valuewrite", "s1", null, { ...write, value: "0" }),
      event("store", "t1", "2", "2", "valuewrite", "s1", null, write),
      event("late", "t1", "3", "3", "atomicfence", "s1", null, { fenceOrder: "seq-cst" }),
      event("load", "t2", "1", "4", "valueread", "s1", null, { value: "5", memory: { ...loc, order: "acquire" } }),
    ];
    for (const competing of [false, true]) {
      const trace = await atomicTrace(competing ? [...entries,
        event("early", "t3", "1", "5", "atomicfence", "s1", null, { fenceOrder: "acq-rel" }),
        event("other", "t3", "2", "6", "valuewrite", "s1", null, write),
      ] : entries);
      const g = makeGraphFromTrace(trace);
      addEdge(g.edges, "init", "load");
      const clocks = computeClocks(g.nodes, g.threadIndex, g.edges)!;
      expect(inferAtomicSyncEdges(trace, clocks, false)).toEqual(competing ? null : []);
      expect(inferAtomicSyncEdges(trace, clocks, true)).toBeNull();
    }
  });

  test("Replay follows a relaxed read to the consuming fence", async () => {
    const memory = { address: "8192", widthBytes: 4, phase: "after", atomicity: "atomic", order: "relaxed" } as const;
    const trace = await atomicTrace([
      event("init", "t2", "1", "1", "valuewrite", "s1", null, { value: "0", memory }),
      event("release", "t1", "1", "2", "atomicfence", "s1", null, { fenceOrder: "release" }),
      event("send", "t1", "2", "3", "valuewrite", "s1", null, { value: "7", memory }),
      event("read", "t2", "2", "4", "valueread", "s1", null, { value: "7", memory }),
      event("acquire", "t2", "3", "5", "atomicfence", "s1", null, { fenceOrder: "acquire" }),
    ]);
    const clean = { text: "", truncated: false };
    const raw = { events: clean, native: clean, failedChecks: clean };
    const graph = candidateOrderingGraph(trace, raw, undefined, { includeAtomics: true });
    expect(graph.edges.get("release")).toContainEqual({ kind: "atomic-sync", to: "acquire" });
  });

  test("Distinguishes exact fixpoint convergence from round-budget exhaustion", async () => {
    const loc = { address: "4096", widthBytes: 4 as const, phase: "after" as const, atomicity: "atomic" as const };
    const trace = await atomicTrace([
      event("init", "t1", "1", "1", "valuewrite", "s1", null, { value: "0", memory: { ...loc, order: "relaxed" } }),
      event("w1", "t1", "2", "2", "valuewrite", "s1", null, { value: "1", memory: { ...loc, order: "release" } }),
      event("a1", "t2", "1", "3", "valueread", "s1", null, { value: "1", memory: { ...loc, order: "acquire" } }),
    ]);

    const g0 = makeGraphFromTrace(trace);
    addEdge(g0.edges, "init", "a1");
    const exhausted = runAtomicSyncFixpoint(trace, g0.nodes, g0.threadIndex, g0.edges, false, 0);
    expect(exhausted.kind).toBe("exhausted");

    const g1 = makeGraphFromTrace(trace);
    addEdge(g1.edges, "init", "a1");
    const converged = runAtomicSyncFixpoint(trace, g1.nodes, g1.threadIndex, g1.edges, false, 1);
    expect(converged.kind).toBe("converged");
    if (converged.kind === "converged") {
      expect(converged.edges).toEqual([["w1", "a1"]]);
    }
  });

  test("Fails closed on same-thread non-acquire RMW release sequence but permits acquire RMW and plain stores", async () => {
    const loc = { address: "4096", widthBytes: 4 as const, phase: "after" as const, atomicity: "atomic" as const };

    // Case 1: t1 writes 1 (release), t2 does relaxed fetch_add(1 -> 2), then t2 loads 2 (acquire)
    const seqTrace = await atomicTrace([
      event("init", "t1", "1", "1", "valuewrite", "s1", null, { value: "0", memory: { ...loc, order: "relaxed" } }),
      event("rel", "t1", "2", "2", "valuewrite", "s1", null, { value: "1", memory: { ...loc, order: "release" } }),
      event("rmw", "t2", "1", "3", "atomicrmw", "s1", null, {
        value: "1",
        memory: { ...loc, order: "relaxed" },
        rmw: { operation: "fetch-add", operand: "1", result: "2", order: "relaxed" },
      }),
      event("acq", "t2", "2", "4", "valueread", "s1", null, { value: "2", memory: { ...loc, order: "acquire" } }),
    ]);
    const gSeq = makeGraphFromTrace(seqTrace);
    addEdge(gSeq.edges, "init", "rmw");
    const seqClocks = computeClocks(gSeq.nodes, gSeq.threadIndex, gSeq.edges)!;
    expect(inferAtomicSyncEdges(seqTrace, seqClocks, false)).toBeNull();

    // Case 2: t1 writes 1 (release) and spins reading 1 (acquire) while t2 later writes 2 (release)
    const plainTrace = await atomicTrace([
      event("init", "t1", "1", "1", "valuewrite", "s1", null, { value: "0", memory: { ...loc, order: "relaxed" } }),
      event("w1", "t1", "2", "2", "valuewrite", "s1", null, { value: "1", memory: { ...loc, order: "release" } }),
      event("spin", "t1", "3", "3", "valueread", "s1", null, { value: "1", memory: { ...loc, order: "acquire" } }),
      event("w2", "t2", "1", "4", "valuewrite", "s1", null, { value: "2", memory: { ...loc, order: "release" } }),
    ]);
    const gPlain = makeGraphFromTrace(plainTrace);
    addEdge(gPlain.edges, "init", "w2");
    const plainClocks = computeClocks(gPlain.nodes, gPlain.threadIndex, gPlain.edges)!;
    expect(inferAtomicSyncEdges(plainTrace, plainClocks, false)).toEqual([]);

    // Case 3: Repeated values from two distinct cross-thread releases are ambiguous and fail closed
    const repeatTrace = await atomicTrace([
      event("init", "t1", "1", "1", "valuewrite", "s1", null, { value: "0", memory: { ...loc, order: "relaxed" } }),
      event("r1", "t1", "2", "2", "valuewrite", "s1", null, { value: "7", memory: { ...loc, order: "release" } }),
      event("r2", "t2", "1", "3", "valuewrite", "s1", null, { value: "7", memory: { ...loc, order: "release" } }),
      event("a3", "t3", "1", "4", "valueread", "s1", null, { value: "7", memory: { ...loc, order: "acquire" } }),
    ]);
    const gRep = makeGraphFromTrace(repeatTrace);
    addEdge(gRep.edges, "init", "r2");
    addEdge(gRep.edges, "init", "a3");
    const repClocks = computeClocks(gRep.nodes, gRep.threadIndex, gRep.edges)!;
    expect(inferAtomicSyncEdges(repeatTrace, repClocks, false)).toBeNull();

    // Case 4: Same-thread acq-rel RMW followed by same-thread acquire load does NOT falsely fail closed
    const acqRelRmwTrace = await atomicTrace([
      event("init", "t1", "1", "1", "valuewrite", "s1", null, { value: "0", memory: { ...loc, order: "relaxed" } }),
      event("rel", "t1", "2", "2", "valuewrite", "s1", null, { value: "1", memory: { ...loc, order: "release" } }),
      event("rmw", "t2", "1", "3", "atomicrmw", "s1", null, {
        value: "1",
        memory: { ...loc, order: "acq-rel" },
        rmw: { operation: "fetch-add", operand: "1", result: "2", order: "acq-rel" },
      }),
      event("acq", "t2", "2", "4", "valueread", "s1", null, { value: "2", memory: { ...loc, order: "acquire" } }),
    ]);
    const gAcqRel = makeGraphFromTrace(acqRelRmwTrace);
    addEdge(gAcqRel.edges, "init", "rmw");
    const acqRelClocks = computeClocks(gAcqRel.nodes, gAcqRel.threadIndex, gAcqRel.edges)!;
    expect(inferAtomicSyncEdges(acqRelRmwTrace, acqRelClocks, false)).toEqual([["rel", "rmw"]]);
  });
});

describe("Independent transitive-closure oracle for vector clocks", () => {
  test("Exhaustively verifies all 1,024 five-vertex forward-edge DAGs across thread partitionings", () => {
    // Every pair (i, j) with 0 <= i < j < 5 gives 10 possible forward edges => 2^10 = 1,024 DAGs
    const pairList: readonly (readonly [number, number])[] = [
      [0, 1], [0, 2], [0, 3], [0, 4],
      [1, 2], [1, 3], [1, 4],
      [2, 3], [2, 4],
      [3, 4],
    ];
    const ids = ["v0", "v1", "v2", "v3", "v4"] as const;
    const threadAssignments: readonly (readonly string[])[] = [
      ["t0", "t1", "t2", "t3", "t4"],
      ["t0", "t0", "t1", "t1", "t2"],
      ["t0", "t1", "t0", "t1", "t0"],
    ];

    for (const assignment of threadAssignments) {
      const nodes = new Map<string, { readonly thread: string }>();
      const threadIndex = new Map<string, number>();
      const baseThreadEdges: [string, string][] = [];
      const lastOnThread = new Map<string, string>();
      for (let i = 0; i < 5; i++) {
        const tid = assignment[i]!;
        if (!threadIndex.has(tid)) threadIndex.set(tid, threadIndex.size);
        nodes.set(ids[i]!, { thread: tid });
        const prev = lastOnThread.get(tid);
        if (prev) baseThreadEdges.push([prev, ids[i]!]);
        lastOnThread.set(tid, ids[i]!);
      }

      for (let mask = 0; mask < 1024; mask++) {
        const edges = new Map<string, Set<string>>();
        for (const [u, v] of baseThreadEdges) addEdge(edges, u, v);
        for (let bit = 0; bit < 10; bit++) {
          if ((mask & (1 << bit)) !== 0) {
            const [i, j] = pairList[bit]!;
            addEdge(edges, ids[i]!, ids[j]!);
          }
        }
        const clocks = computeClocks(nodes, threadIndex, edges);
        expect(clocks).not.toBeNull();
        // Exact Floyd-Warshall / BFS reachability oracle on 5 vertices
        const reach = [0, 1, 2, 3, 4].map((start) => {
          const seen = new Set<string>([ids[start]!]);
          const stack: string[] = [ids[start]!];
          while (stack.length) {
            const cur = stack.pop()!;
            for (const next of edges.get(cur) ?? []) {
              if (!seen.has(next)) { seen.add(next); stack.push(next); }
            }
          }
          return seen;
        });
        for (let i = 0; i < 5; i++) {
          const ci = clocks!.get(ids[i]!)!;
          for (let j = 0; j < 5; j++) {
            expect(clockPrecedes(ci, clocks!.get(ids[j]!)!)).toBe(reach[i]!.has(ids[j]!));
          }
        }
      }
    }
  });
  test("computeClocks matches exact BFS reachability on generated multi-thread DAGs and rejects cycles", () => {
    let seed = 0x5eed1234;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    for (let trial = 0; trial < 20; trial++) {
      const threadCount = 3 + (trial % 3);
      const eventsPerThread = 6;
      const nodes = new Map<string, { readonly thread: string }>();
      const threadIndex = new Map<string, number>();
      const edges = new Map<string, Set<string>>();
      const ids: string[] = [];

      for (let t = 0; t < threadCount; t++) {
        const tid = `t${t}`;
        threadIndex.set(tid, t);
        for (let k = 0; k < eventsPerThread; k++) {
          const id = `${tid}-e${k}`;
          nodes.set(id, { thread: tid });
          ids.push(id);
          if (k > 0) addEdge(edges, `${tid}-e${k - 1}`, id);
        }
      }

      // Add strictly forward cross-thread edges by topological index (k_src < k_dst) to guarantee acyclicity
      for (let e = 0; e < 12; e++) {
        const srcT = nextRand() % threadCount;
        const dstT = (srcT + 1 + (nextRand() % (threadCount - 1))) % threadCount;
        const srcK = nextRand() % (eventsPerThread - 1);
        const dstK = srcK + 1 + (nextRand() % (eventsPerThread - 1 - srcK));
        addEdge(edges, `t${srcT}-e${srcK}`, `t${dstT}-e${dstK}`);
      }

      const clocks = computeClocks(nodes, threadIndex, edges);
      expect(clocks).not.toBeNull();

      // Independent BFS reachability oracle for every node
      const reachable = new Map<string, Set<string>>();
      for (const start of ids) {
        const seen = new Set<string>([start]);
        const queue = [start];
        while (queue.length) {
          const cur = queue.pop()!;
          for (const next of edges.get(cur) ?? []) {
            if (!seen.has(next)) { seen.add(next); queue.push(next); }
          }
        }
        reachable.set(start, seen);
      }

      for (const u of ids) {
        const cu = clocks!.get(u)!;
        const reachU = reachable.get(u)!;
        for (const v of ids) {
          const cv = clocks!.get(v)!;
          expect(clockPrecedes(cu, cv)).toBe(reachU.has(v));
        }
      }
    }

    // Cycle detection
    const cycNodes = new Map([["a", { thread: "t0" }], ["b", { thread: "t1" }]]);
    const cycIdx = new Map([["t0", 0], ["t1", 1]]);
    const cycEdges = new Map([["a", new Set(["b"])], ["b", new Set(["a"])]]);
    expect(computeClocks(cycNodes, cycIdx, cycEdges)).toBeNull();
  });
});

describe("Order-independent double-free and retaining realloc invariants", () => {
  const fullCoverage = { allocations: true, deallocations: true, accesses: true, provenance: true, ordering: true };

  test("Detects unordered cross-thread double-free canonically without fabricating cross-thread edges", () => {
    const input: HeapEvidence = {
      runId: "unordered-df",
      coverage: fullCoverage,
      events: [
        { id: "alloc", threadId: "t0", sequence: "1", segment: "s0", siteId: "sa", kind: "heapallocate",
          heap: { allocationId: "a1", address: "4096", size: "16", allocator: "rust-global", layout: { size: "16", alignment: "8" } } },
        { id: "free-a", threadId: "t1", sequence: "1", segment: "s1", siteId: "sf", kind: "heapfreeattempt",
          heap: { allocationId: "a1", address: "4096", allocator: "rust-global", layout: { size: "16", alignment: "8" } } },
        { id: "done-a", threadId: "t1", sequence: "2", segment: "s1", siteId: "sf", kind: "heapfreecomplete",
          heap: { attemptId: "free-a" } },
        { id: "free-b", threadId: "t2", sequence: "1", segment: "s2", siteId: "sf", kind: "heapfreeattempt",
          heap: { allocationId: "a1", address: "4096", allocator: "rust-global", layout: { size: "16", alignment: "8" } } },
        { id: "done-b", threadId: "t2", sequence: "2", segment: "s2", siteId: "sf", kind: "heapfreecomplete",
          heap: { attemptId: "free-b" } },
      ],
      edges: [
        { beforeId: "alloc", afterId: "free-a", kind: "join", evidence: ["spawn-1"] },
        { beforeId: "alloc", afterId: "free-b", kind: "join", evidence: ["spawn-2"] },
      ],
    };

    const result = analyzeHeapEvidence(input);
    const df = result.rules.find((r) => r.rule === "double-free")!;
    expect(df.findings).toHaveLength(1);
    expect(df.findings[0]).toMatchObject({
      allocationId: "a1",
      releaseEventId: "free-a",
      attemptEventId: "free-b",
    });
    // Evidence contains only real allocation->release paths (no fabricated free-a <-> free-b edge)
    expect(df.findings[0]!.orderingEvidence).toEqual(["alloc", "spawn-1", "free-a", "done-a", "spawn-2", "free-b"]);
  });

  test("Does not report false-positive double-free when unordered failed realloc (released=false) pairs with valid free", () => {
    const input: HeapEvidence = {
      runId: "failed-realloc-and-free",
      coverage: fullCoverage,
      events: [
        { id: "alloc", threadId: "t0", sequence: "1", segment: "s0", siteId: "sa", kind: "heapallocate",
          heap: { allocationId: "a1", address: "4096", size: "16", allocator: "c-malloc" } },
        { id: "realloc-fail", threadId: "t1", sequence: "1", segment: "s1", siteId: "sr", kind: "heapfreeattempt",
          heap: { allocationId: "a1", address: "4096", allocator: "c-malloc", operation: "realloc" } },
        { id: "realloc-done", threadId: "t1", sequence: "2", segment: "s1", siteId: "sr", kind: "heapfreecomplete",
          heap: { attemptId: "realloc-fail", released: false } },
        { id: "free-valid", threadId: "t2", sequence: "1", segment: "s2", siteId: "sf", kind: "heapfreeattempt",
          heap: { allocationId: "a1", address: "4096", allocator: "c-malloc" } },
        { id: "free-done", threadId: "t2", sequence: "2", segment: "s2", siteId: "sf", kind: "heapfreecomplete",
          heap: { attemptId: "free-valid" } },
      ],
      edges: [
        { beforeId: "alloc", afterId: "realloc-fail", kind: "join", evidence: ["spawn-1"] },
        { beforeId: "alloc", afterId: "free-valid", kind: "join", evidence: ["spawn-2"] },
      ],
    };

    const result = analyzeHeapEvidence(input);
    const df = result.rules.find((r) => r.rule === "double-free")!;
    expect(df.findings).toEqual([]);
  });
});

describe("Interior-pointer lifetime matrix under complete vs partial coverage", () => {
  const fullCoverage = { allocations: true, deallocations: true, accesses: true, provenance: true, ordering: true };
  const partialCoverage = { allocations: false, deallocations: false, accesses: false, provenance: false, ordering: false };

  test("Distinguishes verified live interior/non-heap frees from unresolved historical/reused addresses", () => {
    // 1. Verified live allocation (proven allocationId) + interior pointer -> Finding even under partial coverage
    const verifiedInterior = analyzeHeapEvidence({
      runId: "verified-interior",
      coverage: partialCoverage,
      events: [
        { id: "alloc", threadId: "t0", sequence: "1", segment: "s0", siteId: "sa", kind: "heapallocate",
          heap: { allocationId: "a1", address: "4096", size: "128", allocator: "c-malloc" } },
        { id: "free", threadId: "t0", sequence: "2", segment: "s0", siteId: "sf", kind: "heapfreeattempt",
          heap: { allocationId: "a1", address: "4112", allocator: "c-malloc" } },
      ],
      edges: [],
    }).rules.find((r) => r.rule === "invalid-free")!;
    expect(verifiedInterior.findings).toHaveLength(1);
    expect(verifiedInterior.findings[0]!.reasons).toContain("interior-pointer");

    // 2. Verified non-heap pointer (stack) -> Finding even under partial coverage
    const nonHeap = analyzeHeapEvidence({
      runId: "verified-stack",
      coverage: partialCoverage,
      events: [
        { id: "free", threadId: "t0", sequence: "1", segment: "s0", siteId: "sf", kind: "heapfreeattempt",
          heap: { allocationId: null, address: "8192", allocator: "c-malloc", provenance: "stack" } },
      ],
      edges: [],
    }).rules.find((r) => r.rule === "invalid-free")!;
    expect(nonHeap.findings).toHaveLength(1);
    expect(nonHeap.findings[0]!.reasons).toContain("stack-pointer");

    // 3. Historical containing allocation with unresolved provenance (allocationId: null) under partial coverage
    // (models legitimate address reuse after an unobserved free + unobserved alloc at +16) -> Incomplete, 0 findings
    const reusedUnderPartial = analyzeHeapEvidence({
      runId: "reused-address-partial",
      coverage: partialCoverage,
      events: [
        { id: "alloc", threadId: "t0", sequence: "1", segment: "s0", siteId: "sa", kind: "heapallocate",
          heap: { allocationId: "a1", address: "4096", size: "128", allocator: "c-malloc" } },
        { id: "free", threadId: "t0", sequence: "2", segment: "s0", siteId: "sf", kind: "heapfreeattempt",
          heap: { allocationId: null, address: "4112", allocator: "c-malloc" } },
      ],
      edges: [],
    }).rules.find((r) => r.rule === "invalid-free")!;
    expect(reusedUnderPartial.status).toBe("incomplete");
    expect(reusedUnderPartial.findings).toEqual([]);

    // 4. Same unresolved attempt under COMPLETE allocation/deallocation coverage proves a1 is still live -> Finding
    const completeCoverageInterior = analyzeHeapEvidence({
      runId: "interior-complete-coverage",
      coverage: fullCoverage,
      events: [
        { id: "alloc", threadId: "t0", sequence: "1", segment: "s0", siteId: "sa", kind: "heapallocate",
          heap: { allocationId: "a1", address: "4096", size: "128", allocator: "c-malloc" } },
        { id: "free", threadId: "t0", sequence: "2", segment: "s0", siteId: "sf", kind: "heapfreeattempt",
          heap: { allocationId: null, address: "4112", allocator: "c-malloc" } },
      ],
      edges: [],
    }).rules.find((r) => r.rule === "invalid-free")!;
    expect(completeCoverageInterior.findings).toHaveLength(1);
    expect(completeCoverageInterior.findings[0]!.reasons).toContain("interior-pointer");
  });
});
