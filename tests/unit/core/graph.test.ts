// What: Tests relationship graph projection, selection namespaces, trace site projection, and observed call overlays.
// Why: Protects src/core/graph/{index,facts,observed,trace,limits} invariants without external services.
// Expected: Source and trace graphs project exact edges, bounds, focus, and unconfirmed-build metadata deterministically.

import { describe, expect, test } from "bun:test";
import { matchesGraphSelection, projectGraph, projectObservedCalls, projectTraceGraph } from "../../../src/core/graph/index";
import type { SourceFacts, SourceRange } from "../../../src/core/source/protocol";
import { type ValidatedTrace } from "../../../src/core/trace";
import { canonical, digest, event, fixture as traceFixture, open as openTrace, unmatchedReturnFixture } from "../../fixtures/core/trace";

describe("Relationship graph", () => {
  const at = (start: number): SourceRange => ({ start, end: start + 1, startLine: 1, endLine: 1 });

  function factsFixture(): SourceFacts {
    const caller = { id: "caller", language: "c", name: "dispatch", symbol: "dispatch", kind: "definition",
      abi: "C", signature: "void dispatch(void)", callbackParameters: [], range: at(1), conditional: false };
    const target = { id: "target", language: "rust", name: "advance", symbol: "advance", kind: "definition",
      abi: "C", signature: "fn advance(counter: *mut u32)", callbackParameters: [], range: at(2), conditional: false };
    const call = (id: string, start: number) => ({ id, kind: "direct-call", status: "candidate", fromId: "caller",
      toId: "target", callerId: "caller", fromLanguage: "c", toLanguage: "rust", symbol: "advance", range: at(start),
      reason: "candidate FFI call", callForm: "identifier", resolution: "candidate", receiver: null, method: null, path: null, arguments: [] });
    return {
      regions: [], detection: { status: "partial", languages: ["c", "rust"], entryPoint: { kind: "none", functionIds: [], reason: "test" }, metrics: { attempts: 0, parsedBytes: 0 } },
      functions: [caller, target],
      relationships: [call("call-one", 10), call("call-two", 20), { ...call("print", 30), toId: null, toLanguage: null, status: "unresolved", symbol: "printf", resolution: "external" }],
      resources: [
        { id: "first", language: "c", name: "first", kind: "scalar", declaredType: "int", storage: "global", ownerId: null, range: at(3), conditional: false },
        { id: "second", language: "c", name: "second", kind: "scalar", declaredType: "int", storage: "global", ownerId: null, range: at(4), conditional: false },
        { id: "parameter", language: "rust", name: "counter", kind: "pointer-parameter", declaredType: "*mut u32", storage: "parameter", ownerId: "target", range: at(5), conditional: false },
      ],
      accesses: [{ id: "read", language: "rust", resourceId: "parameter", callerId: "target", kind: "volatile-read", range: at(40), conditional: false }],
      bindings: [
        { id: "binding-one", callId: "call-one", argumentIndex: 0, resourceId: "first", parameterId: "parameter", range: at(11), status: "candidate" },
        { id: "binding-two", callId: "call-two", argumentIndex: 0, resourceId: "second", parameterId: "parameter", range: at(21), status: "candidate" },
      ],
      diagnostics: [], limitations: [],
    } as SourceFacts;
  }

  test("Separates typed selection namespaces, projects scoped bindings, crossing focus, and callback edges", () => {
    expect(matchesGraphSelection({ kind: "lock", id: "same" }, { kind: "event", id: "same" })).toBe(false);
    expect(matchesGraphSelection({ kind: "lock", id: "same" }, { kind: "lock", id: "same" })).toBe(true);
    expect(matchesGraphSelection({ kind: "lock", id: "same" }, "same")).toBe(true);

    const facts = factsFixture();
    const all = projectGraph(facts, { mode: "all" });
    const bindings = all.edges.filter((e) => e.kind === "binding");
    expect(bindings.map((e) => [e.contextId, e.evidence.map((i) => i.id)])).toEqual([
      ["call-one", ["binding-one", "call-one"]],
      ["call-two", ["binding-two", "call-two"]],
    ]);
    expect(all.nodes.some((n) => n.kind === "external")).toBe(true);

    // Initial crossing focus omits externals; focusId pulls target context in
    const focused = projectGraph(facts);
    expect(focused.nodes.some((n) => n.kind === "external")).toBe(false);
    expect(focused.omittedNodes).toBeGreaterThan(0);
    expect(projectGraph(facts, { focusId: "second" }).edges.some((e) => e.contextId === "call-two")).toBe(true);

    // Callback edges and unconfirmed build participation vs conditional compilation
    facts.relationships.push({ ...facts.relationships[0]!, id: "cb", kind: "callback-argument", fromId: "target", toId: "caller", callerId: "caller" });
    facts.regions = ["c", "rust"].flatMap((lang) => [
      { id: `${lang}-outer`, language: lang as "c" | "rust", context: "source" as const, status: "resolved" as const, buildParticipation: "source" as const, range: { ...at(0), end: 100 }, evidence: "source" },
      { id: `${lang}-inner`, language: lang as "c" | "rust", context: "comment" as const, status: "candidate" as const, buildParticipation: "unconfirmed" as const, range: { ...at(0), end: 50 }, evidence: "comment" },
    ]);
    const cbGraph = projectGraph(facts, { mode: "all" });
    expect(cbGraph.edges.find((e) => e.evidence[0]!.id === "cb")?.kind).toBe("callback");
    expect(cbGraph.nodes.find((n) => n.evidence[0]!.id === "first")?.buildUnconfirmed).toBe(true);
    expect(cbGraph.edges.find((e) => e.evidence[0]!.id === "read")?.buildUnconfirmed).toBe(true);
  });

  test("Enforces node/edge limits and distinguishes literal signature text from conditional status", () => {
    const dense = factsFixture();
    dense.functions = Array.from({ length: 60 }, (_, i) => ({ ...dense.functions[0]!, id: `f${i}` }));
    dense.resources = []; dense.accesses = []; dense.bindings = [];
    dense.relationships = Array.from({ length: 120 }, (_, i) => ({ ...dense.relationships[0]!, id: `s${i}`, fromId: `f${i % 40}`, toId: `f${(i + 1) % 40}`, callerId: `f${i % 40}`, range: at(i + 100) }));
    const bounded = projectGraph(dense, { mode: "all" });
    expect(bounded.nodes).toHaveLength(40);
    expect(bounded.edges).toHaveLength(80);
    expect(bounded.omittedNodes).toBe(20);
    expect(bounded.omittedEdges).toBe(40);

    const lit = factsFixture();
    const sig = "int dispatch(const char *name /* build participation unconfirmed */)";
    lit.functions[0]!.signature = sig;
    lit.functions[0]!.conditional = true;
    const node = projectGraph(lit, { mode: "all" }).nodes.find((n) => n.evidence[0]!.id === "caller")!;
    expect(node.displayDetail).toBe(`${sig} · conditional compilation unresolved`);
  });

  test("Projects trace graphs with site bounds and prefix observed-call overlays", async () => {
    const siteTrace = {
      bundle: {
        callables: [{ id: "fn", name: "work", language: "rust", sourceId: "s", range: at(1) }],
        resources: [],
        siteMap: Array.from({ length: 81 }, (_, i) => ({ id: `site-${i}`, label: `site ${i}`, language: "rust", sourceId: "s", range: at(i + 2), callableId: "fn", resourceId: null })),
      },
      orderedEvents: [],
    } as unknown as ValidatedTrace;
    expect(projectTraceGraph(siteTrace)).toMatchObject({ omittedSites: 1, nodes: [{ rows: expect.any(Array) }] });
    expect(projectTraceGraph(siteTrace, { focusId: "site-80" }).nodes[0]!.rows.some((r) => r.evidence[0]!.id === "site-80")).toBe(true);

    // Prefix call links and interrupted parent context
    const trace = await openTrace(await traceFixture());
    const graph = projectTraceGraph(trace, { mode: "all" });
    const childEntry = trace.orderedEvents.findIndex((i) => i.id === "e2");
    expect(projectObservedCalls(trace, childEntry, graph).calls.some((c) => c.callId === "c1")).toBe(false);
    expect(projectObservedCalls(trace, childEntry + 1, graph).calls.find((c) => c.callId === "c1")).toMatchObject({
      parentCallId: "c0", fromNodeId: "trace-callable:main", toNodeId: "trace-callable:worker", eventId: "e2",
    });

    const interrupted = await openTrace(await unmatchedReturnFixture());
    const links = projectObservedCalls(interrupted, interrupted.orderedEvents.length, projectTraceGraph(interrupted, { mode: "all" })).calls;
    expect(links.some((c) => c.callId === "c1")).toBe(true);
    expect(links.some((c) => c.callId === "c2")).toBe(false);

    // Hidden call counts & shared overlay capacity
    const hiddenBundle = await traceFixture();
    for (const s of hiddenBundle.siteMap) s.resourceId = null;
    hiddenBundle.instrumentation.siteMapHash = await digest(canonical(hiddenBundle.siteMap));
    const hiddenTrace = await openTrace(hiddenBundle);
    const focusedGraph = projectTraceGraph(hiddenTrace, { focusId: "worker" });
    expect(projectObservedCalls(hiddenTrace, hiddenTrace.orderedEvents.findIndex((i) => i.id === "e2") + 1, focusedGraph)).toEqual({ calls: [], omittedCalls: 1 });

    const dense = await traceFixture();
    dense.siteMap = [dense.siteMap[0]!, { ...dense.siteMap[1]!, resourceId: null }];
    dense.instrumentation.siteMapHash = await digest(canonical(dense.siteMap));
    dense.calls = [{ id: "root", callableId: "main", parentId: null, threadId: "t1" },
      ...Array.from({ length: 82 }, (_, i) => ({ id: `call-${i}`, callableId: "worker", parentId: "root", threadId: "t1" }))];
    dense.events = [event("root-entry", "t1", "1", "1", "scopeenter", "s1", "root"),
      ...Array.from({ length: 82 }, (_, i) => [
        event(`c-${i}-in`, "t1", String(i * 2 + 2), String(i * 2 + 2), "scopeenter", "s2", `call-${i}`),
        event(`c-${i}-out`, "t1", String(i * 2 + 3), String(i * 2 + 3), "scopeexit", "s2", `call-${i}`),
      ]).flat()];
    dense.relations = []; dense.supervisor.completeness = "incomplete";
    const denseTrace = await openTrace(dense);
    expect(projectObservedCalls(denseTrace, denseTrace.orderedEvents.length, projectTraceGraph(denseTrace, { mode: "all" }), "call-0"))
      .toMatchObject({ omittedCalls: 0 });
  });
});
