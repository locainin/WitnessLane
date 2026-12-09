// What: Tests trace indexing, deep snapshot freezing, validation precedence, Unicode boundaries, scope context, and sequence gaps.
// Why: Protects src/core/trace/* invariants against regressions without external services.
// Expected: Valid traces index exact crossings/ancestry; malformed, inconsistent, or surrogate-splitting traces fail closed.

import { describe, expect, test } from "bun:test";
import { focusHistory } from "../../../src/core/replay/focus";
import { nextCrossing, replay, visibleEvents } from "../../../src/core/replay/index";
import { canonicalSiteMap, sha256, validateTraceValue } from "../../../src/core/trace";
import { traceIndex } from "../../../src/core/trace/indexing";
import { freezeSnapshot, isFrozenSnapshot } from "../../../src/core/trace/snapshot";
import { canonical, digest, event, fixture, open, unmatchedReturnFixture } from "../../fixtures/core/trace";

describe("Trace indexing and snapshots", () => {
  test("Caches validated trace indexes, tracks crossings/parents/returns, and excludes aborted or unentered contexts", async () => {
    const trace = await open(await fixture());
    const index = traceIndex(trace);
    expect(traceIndex(trace)).toBe(index);
    expect(traceIndex(await open(await fixture()))).not.toBe(index);
    expect(index.eventsById.get("e5")?.value).toBe("9007199254740993");
    expect(index.observedParents.get("c1")).toBe("c0");
    expect(index.observedParents.get("c2")).toBe("c1");
    expect([...index.crossings.values()].map(({ eventId, from, to, kind }) => [eventId, from, to, kind])).toEqual([
      ["e2", "c", "rust", "entry"], ["e6", "rust", "c", "entry"],
      ["e7", "c", "rust", "return"], ["e8", "rust", "c", "return"],
    ]);

    // Unobserved entry or unmatched return omits unproved crossings and descendants
    const unmatched = await open(await unmatchedReturnFixture());
    expect(traceIndex(unmatched).observedParents.has("c2")).toBe(false);
    expect(traceIndex(unmatched).observedReturns.has("e8")).toBe(false);

    // Aborted scope is not a return crossing; same-language call records observedReturn without crossing
    const aborted = await fixture();
    aborted.events.find((i) => i.id === "e7")!.kind = "scopeabort";
    expect(traceIndex(await open(aborted)).crossings.has("e7")).toBe(false);

    const sameLang = await fixture();
    sameLang.callables.find((i) => i.id === "worker")!.language = "c";
    sameLang.siteMap.find((i) => i.id === "s2")!.language = "c";
    sameLang.instrumentation.siteMapHash = await digest(canonical(sameLang.siteMap));
    const slIndex = traceIndex(await open(sameLang));
    expect(slIndex.crossings.has("e8")).toBe(false);
    expect(slIndex.observedReturns.has("e8")).toBe(true);
  });

  test("Deeply freezes shallow-frozen snapshot children", () => {
    const nested = { observed: false };
    const child = Object.freeze({ nested });
    const snapshot = { child };
    expect(isFrozenSnapshot(child)).toBe(false);
    freezeSnapshot(snapshot);
    expect(isFrozenSnapshot(snapshot)).toBe(true);
    expect(Object.isFrozen(nested)).toBe(true);
    expect(() => { nested.observed = true; }).toThrow();
  });
});

describe("Trace validation and scope context", () => {
  test("Enforces deterministic validation precedence and rejects malformed fields", async () => {
    const bundle = await fixture();
    const [first, second] = bundle.events;
    const source = bundle.sources[0]!;
    const sourceHash = source.sha256;
    const siteMapHash = bundle.instrumentation.siteMapHash;
    const relation = bundle.relations[0]!;

    second!.id = first!.id;
    source.sha256 = "0".repeat(64);
    bundle.instrumentation.siteMapHash = "0".repeat(64);
    bundle.resources[0]!.id = "s1";
    bundle.callables[0]!.sourceId = "missing";
    bundle.resourceInstances[0]!.resourceId = "missing";
    bundle.coverage.eventKinds.push("scopeenter");
    first!.callId = null;
    first!.runId = "other";
    first!.threadId = "missing";
    second!.sequence = first!.sequence;
    relation.beforeId = "missing";
    bundle.supervisor.code = null;

    const fail = async (message: string) => { await expect(validateTraceValue(bundle)).rejects.toMatchObject({ name: "TraceError", message }); };
    await fail("Duplicate event ID"); second!.id = "e2";
    await fail("Source hash mismatch"); source.sha256 = sourceHash;
    await fail("Site map hash mismatch"); bundle.instrumentation.siteMapHash = siteMapHash;
    await fail("Duplicate source evidence ID"); bundle.resources[0]!.id = "counter";
    await fail("Unknown source reference"); bundle.callables[0]!.sourceId = "source";
    await fail("Unknown resource instance reference"); bundle.resourceInstances[0]!.resourceId = "counter";
    await fail("Duplicate coverage kind"); bundle.coverage.eventKinds.pop();
    await fail("Scope event lacks a call ID"); first!.callId = "c0";
    await fail("Event does not match run or coverage"); first!.runId = "run";
    await fail("Unknown event thread"); first!.threadId = "t1";
    await fail("Duplicate thread sequence"); second!.sequence = "2";
    await fail("Invalid ordering reference"); relation.beforeId = "e5";
    await fail("Invalid supervisor outcome"); bundle.supervisor.code = "1";
    await expect(validateTraceValue(bundle)).resolves.toBeDefined();
  });

  test("Rejects Unicode surrogate splits, validates 64-bit sequences, and enforces scopeContext rules", async () => {
    const bundle = await fixture();
    const src = bundle.sources[0]!;
    const start = src.text.length;
    src.text += String.fromCodePoint(0x1f986);
    src.sha256 = await sha256(src.text);
    const site = bundle.siteMap[0]!;
    site.range = { start, end: start + 2, startLine: 5, endLine: 5 };
    bundle.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.siteMap));
    await expect(validateTraceValue(bundle)).resolves.toBeDefined();
    site.range = { start: start + 1, end: start + 2, startLine: 5, endLine: 5 };
    bundle.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.siteMap));
    await expect(validateTraceValue(bundle)).rejects.toThrow("Source range splits a Unicode character");

    // 64-bit sequence ordering and evidence loss detection
    const big = await fixture();
    for (const e of big.events) e.sequence = (BigInt(e.sequence) + 9007199254740992n).toString();
    big.events.reverse();
    const bigTrace = await validateTraceValue(big);
    expect(bigTrace.hasRepresentedEvidenceLoss).toBe(false);
    expect(bigTrace.orderedEvents.filter((e) => e.threadId === "t1").map((e) => e.id)).toEqual(["e1", "e2", "e5", "e6", "e7", "e8", "e10", "e11"]);
    expect((await validateTraceValue(big, true)).hasRepresentedEvidenceLoss).toBe(true);

    // Unknown scopeContext requires incomplete capture and null callId
    const ctx = await fixture();
    const read = ctx.events.find((e) => e.id === "e5")!;
    read.callId = null; read.scopeContext = { state: "unknown", rawScope: "2", rawParent: "1" };
    await expect(open(ctx)).rejects.toThrow(/unknown scope context/i);
    ctx.supervisor.completeness = "incomplete";
    await expect(open(ctx)).resolves.toBeDefined();
    read.callId = "c1";
    await expect(open(ctx)).rejects.toThrow(/unknown scope has a call ID/i);
  });
});

describe("Trace sequence gaps", () => {
  async function gapFixture() {
    const bundle = await fixture();
    bundle.events = bundle.events.filter((i) => i.id !== "e5");
    bundle.relations = [];
    return bundle;
  }

  test("Propagates context uncertainty, breaks ancestry across gaps, and preserves independent thread ancestry", async () => {
    const bundle = await gapFixture();
    bundle.coverage.eventKinds = bundle.coverage.eventKinds.filter((k) => k !== "threadstart");
    bundle.supervisor.completeness = "incomplete";
    const trace = await open(bundle);
    const index = traceIndex(trace);
    const threadAt = (eventId: string, id: string) => replay(trace, index.eventPositions.get(eventId)!).threads.find((t) => t.id === id)!;
    expect(threadAt("e2", "t1").contextUncertain).toBe(false);
    expect(threadAt("e6", "t1")).toMatchObject({ context: ["c2"], contextUncertain: true });
    expect(threadAt("e7", "t2").contextUncertain).toBe(false);

    // Ancestry across gap is severed while post-gap fresh children remain linked
    const anc = await gapFixture();
    anc.calls.push({ id: "fresh-child", callableId: "worker", threadId: "t1", parentId: "c2" });
    for (const item of anc.events) if (item.threadId === "t1" && BigInt(item.sequence) >= 5n) item.sequence = String(BigInt(item.sequence) + 3n);
    anc.events.push(
      event("after-gap-read", "t1", "5", "450", "valueread", "s3", "c2", { value: "42" }),
      event("fresh-enter", "t1", "6", "455", "scopeenter", "s2", "fresh-child"),
      event("fresh-exit", "t1", "7", "460", "scopeexit", "s2", "fresh-child"),
    );
    const ancTrace = await open(anc);
    const ancIdx = traceIndex(ancTrace);
    expect(ancIdx.observedParents.get("c1")).toBe("c0");
    expect(ancIdx.observedParents.has("c2")).toBe(false);
    expect(ancIdx.observedParents.get("fresh-child")).toBe("c2");
    expect(ancIdx.crossings.has("e6")).toBe(false);
    expect(nextCrossing(replay(ancTrace, ancTrace.orderedEvents.findIndex((i) => i.id === "e2") + 1))).toMatchObject({ eventId: "fresh-enter" });
    const end = replay(ancTrace, ancTrace.orderedEvents.length);
    expect(visibleEvents(end, { callTreeId: "c0" }).some((i) => i.id === "after-gap-read")).toBe(false);
    expect(focusHistory(ancIdx, { kind: "call", callId: "c0" }, end.cursor).some((i) => i.id === "after-gap-read")).toBe(false);

    // Return across a gap stays uncertain without dropping unaffected threads
    const retGap = await gapFixture();
    retGap.events.find((i) => i.id === "e6")!.sequence = "3";
    const retTrace = await open(retGap);
    expect(traceIndex(retTrace).observedParents.get("c2")).toBe("c1");
    expect(traceIndex(retTrace).observedReturns.has("e7")).toBe(false);

    // Unknown parent marks thread context uncertain
    const unkParent = await fixture();
    unkParent.supervisor.completeness = "incomplete";
    unkParent.calls.find((c) => c.id === "c3")!.parentKnown = false;
    const upTrace = await open(unkParent);
    expect(replay(upTrace, traceIndex(upTrace).eventPositions.get("e3")!).threads.find((t) => t.id === "t2"))
      .toMatchObject({ context: ["c3"], contextUncertain: true });
  });
});
