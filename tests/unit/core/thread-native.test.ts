// What: Tests native thread handoff extraction and cross-thread happens-before ordering.
// Why: Protects src/core/thread/native/{custody,handoffs,order} and ordering graph invariants without external services.
// Expected: Verified create/join handoffs order child/parent events cleanly; tampered, cyclic, or unproved journals fail closed.

import { describe, expect, test } from "bun:test";
import { nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { candidateOrderingGraph as orderingGraph } from "../../../src/core/ordering/candidates";
import { orderingPath } from "../../../src/core/ordering/graph";
import { nativeThreadHandoffs } from "../../../src/core/thread/native/handoffs";
import { canonicalSiteMap, sha256 } from "../../../src/core/trace";
import type { RawNativeRow as Row } from "../../fixtures/core/native";
import { abstractRecording } from "../../fixtures/core/race";
import { event, open } from "../../fixtures/core/trace";

describe("Thread handoffs", () => {
  function history(): Row[] {
    const row = (tid: string, seq: string, observationOrder: string, kind: string, site: string, token = "17", targetTid = "0", parentTid = "0", status = "0"): Row =>
      ({ pid: "1", tid, seq, observationOrder, kind, site, threadToken: token, targetTid, parentTid, status });
    return [
      row("1", "1", "2", "thread-create-start", "create-1", "17", "0", "1"),
      row("1", "2", "3", "thread-create-end", "create-1", "17", "0", "1"),
      row("2", "1", "1", "thread-start", "create-1", "17", "2", "1"),
      row("2", "2", "4", "thread-function-return", "create-1", "17", "2", "1"),
      row("1", "3", "5", "join-start", "join-1"),
      row("1", "4", "6", "join-end", "join-1"),
    ];
  }

  const analyze = (rows: Row[], truncated = false) =>
    nativeThreadHandoffs(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", new Set(["create-1", "join-1"]), "1", truncated);

  test("Qualifies order-independent token handoffs, cleanup before join, resolved targets, and excludes failed ops", () => {
    const result = analyze(history().reverse());
    expect(result.status).toBe("qualified");
    expect(result.edges).toMatchObject([
      { kind: "create", token: "17", before: { tid: "1", seq: "1" }, after: { tid: "2", seq: "1" } },
      { kind: "join", token: "17", before: { tid: "2", seq: "2" }, after: { tid: "1", seq: "4" } },
    ]);

    // Cleanup lock observation on child extends join source
    const cleanup = [...history(), { kind: "lock-created", site: "create-1", pid: "1", tid: "2", seq: "3", observationOrder: "5", status: "0", lockId: "1", address: "1024", size: "40", mode: "pthread-default" }];
    expect(analyze(cleanup).edges.find((e) => e.kind === "join")?.before).toMatchObject({ tid: "2", seq: "3" });

    // Resolved join-end targetTid succeeds; failed join or failed create excluded
    const resolved = history(); resolved.find((r) => r.kind === "join-end")!.targetTid = "2";
    expect(analyze(resolved).status).toBe("qualified");
    const failedJoin = history(); failedJoin.find((r) => r.kind === "join-end")!.status = "3";
    expect(analyze(failedJoin).edges).toMatchObject([{ kind: "create" }]);
    const failedCreate = history().slice(0, 2); failedCreate[1]!.status = "11";
    expect(analyze(failedCreate)).toMatchObject({ status: "qualified", edges: [] });
  });

  test("Fails closed on missing completions, contradictory identities, reused tokens, truncation, and join cycles", () => {
    const mutations: Array<(rows: Row[]) => Row[] | void> = [
      (rows) => rows.filter((r) => r.kind !== "thread-create-end"),
      (rows) => { rows.find((r) => r.kind === "thread-start")!.parentTid = "3"; },
      (rows) => { rows.find((r) => r.kind === "join-end")!.targetTid = "3"; },
      (rows) => { rows.push({ ...rows.find((r) => r.kind === "thread-start")!, tid: "3", targetTid: "3" }); },
      (rows) => { rows.find((r) => r.kind === "thread-create-end")!.site = "join-1"; },
      (rows) => { rows.find((r) => r.kind === "join-start")!.threadToken = "0"; },
      (rows) => { delete rows[0]!.observationOrder; },
      (rows) => { rows.find((r) => r.kind === "join-end")!.seq = "3"; },
    ];
    for (const mutate of mutations) {
      const rows = history();
      expect(analyze(mutate(rows) ?? rows)).toMatchObject({ status: "incomplete", edges: [] });
    }
    expect(analyze(history(), true)).toMatchObject({ status: "incomplete", edges: [] });

    // Mutual join cycle fails closed
    const mk = (tid: string, seq: number, kind: string, token: string, targetTid: string, parentTid: string): Row => ({
      pid: "1", tid, seq: String(seq), observationOrder: String(seq), kind, site: kind.startsWith("join-") ? "join-1" : "create-1",
      threadToken: token, targetTid, parentTid, status: "0",
    });
    expect(analyze([
      mk("1", 1, "thread-create-start", "17", "0", "1"), mk("1", 2, "thread-create-end", "17", "0", "1"),
      mk("1", 3, "thread-create-start", "18", "0", "1"), mk("1", 4, "thread-create-end", "18", "0", "1"),
      mk("2", 1, "thread-start", "17", "2", "1"), mk("2", 2, "join-start", "18", "0", "0"), mk("2", 3, "join-end", "18", "0", "0"), mk("2", 4, "thread-function-return", "17", "2", "1"),
      mk("3", 1, "thread-start", "18", "3", "1"), mk("3", 2, "join-start", "17", "0", "0"), mk("3", 3, "join-end", "17", "0", "0"), mk("3", 4, "thread-function-return", "18", "3", "1"),
    ])).toMatchObject({ status: "incomplete", edges: [] });
  });
});

describe("Thread ordering", () => {
  async function bridgeFixture(extraChildren = 0) {
    const recording = await abstractRecording(true);
    const bundle = recording.timeline;
    bundle.threads = [{ id: "t1", nativeId: "77" }, { id: "t2", nativeId: "88" }, { id: "t3", nativeId: "99" }];
    bundle.coverage.eventKinds.push("heapallocate", "heapfreeattempt", "heapfreecomplete", "heapaccess");
    const callerText = "a\npthread_create();\npthread_join();\n";
    const createSite = `c-thread-create-${callerText.indexOf("pthread_create")}`;
    const joinSite = `c-join-${callerText.indexOf("pthread_join")}`;
    const unit = bundle.sources.find((i) => i.id === "c")!;
    unit.text = "a\nwitness_thread_create(0);\nwitness_thread_join(0);\n";
    unit.sha256 = await sha256(unit.text);
    const caller = { id: "original", text: callerText, sha256: await sha256(callerText) };
    bundle.sources.push(caller);
    for (const [old, id, label, name, line] of [["create", createSite, "thread-create", "witness_thread_create", 2],
      ["join", joinSite, "join", "witness_thread_join", 3]] as const) {
      const site = bundle.siteMap.find((i) => i.id === old)!;
      const start = unit.text.indexOf(name);
      const authored = `pthread_${old}()`;
      const sStart = caller.text.indexOf(authored);
      Object.assign(site, { id, label, range: { start, end: start + name.length + 3, startLine: line, endLine: line },
        original: { sourceId: caller.id, range: { start: sStart, end: sStart + authored.length, startLine: line, endLine: line } } });
    }
    recording.compilerInventory!.cThreadHandoffSites = [
      { siteId: createSite, operation: "create", line: 2, column: 1 },
      { siteId: joinSite, operation: "join", line: 3, column: 1 },
    ];
    bundle.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.siteMap));
    bundle.events = [
      event("root-start", "t1", "1", "1", "threadstart", null, null),
      event("root-end", "t1", "2", "10", "threadend", null, null),
      event("first-start", "t2", "1", "2", "threadstart", null, null),
      event("event-88-2", "t2", "2", "3", "heapallocate", createSite, null, { heap: { allocationId: "event-88-2", address: "4096", size: "8", allocator: "c-malloc" } }),
      event("event-88-3", "t2", "3", "4", "heapfreeattempt", createSite, null, { heap: { allocationId: "event-88-2", address: "4096", allocator: "c-malloc" } }),
      event("done", "t2", "4", "5", "heapfreecomplete", createSite, null, { heap: { attemptId: "event-88-3" } }),
      event("first-end", "t2", "5", "6", "threadend", null, null),
      event("second-start", "t3", "1", "2", "threadstart", null, null),
      event("use", "t3", "2", "3", "heapaccess", createSite, null, { heap: { allocationId: "event-88-2", address: "4096", widthBytes: 8, mode: "read", atomicity: "non-atomic", phase: "before" } }),
      event("second-end", "t3", "3", "4", "threadend", null, null),
    ];
    const eventOrders = new Map([["root-start", "1"], ["root-end", String(10 + 4 * extraChildren)], ["first-start", "2"], ["event-88-2", "3"],
      ["event-88-3", "4"], ["done", "5"], ["first-end", "6"], ["second-start", "2"], ["use", "3"], ["second-end", "4"]]);
    for (let i = 0; i < extraChildren; i++) {
      const tid = String(100 + i), id = `extra-${i}`;
      bundle.threads.push({ id, nativeId: tid });
      bundle.events.push(event(`${id}-start`, id, "1", "2", "threadstart", null, null),
        event(`${id}-use`, id, "2", "3", "heapaccess", createSite, null, { heap: { allocationId: "event-88-2", address: "4096", widthBytes: 8, mode: "read", atomicity: "non-atomic", phase: "before" } }),
        event(`${id}-end`, id, "3", "4", "threadend", null, null));
      eventOrders.set(`${id}-start`, "2"); eventOrders.set(`${id}-use`, "3"); eventOrders.set(`${id}-end`, "4");
    }
    const ids = new Map(bundle.threads.map((t) => [t.id, t.nativeId]));
    const raw = bundle.events.map((item) => {
      let heap;
      if (item.heap && "allocationId" in item.heap) {
        const { allocationId: _a, ...p } = item.heap;
        heap = item.kind === "heapallocate" ? p : { ...p, allocationSequence: "2", ...(ids.get(item.threadId) !== "88" ? { allocationThread: "88" } : {}) };
      } else if (item.heap && "attemptId" in item.heap) {
        const { attemptId: _b, ...p } = item.heap;
        heap = { ...p, attemptSequence: "3" };
      }
      return { pid: "77", tid: ids.get(item.threadId), seq: item.sequence, observationOrder: eventOrders.get(item.id),
        kind: item.kind, site: item.siteId, value: item.value, extra: item.memory?.address ?? "0",
        ...(heap ? { heap } : {}), ...(item.id === "root-start" ? { libcThreadProvider: "glibc" } : {}) };
    }).sort((a, b) => a.tid !== b.tid ? Number(BigInt(a.tid!) - BigInt(b.tid!)) : Number(BigInt(a.seq) - BigInt(b.seq)));
    const jRow = (tid: string, seq: number, order: number, kind: string, token: string, targetTid: string, parentTid: string): Row => ({
      pid: "77", tid, seq: String(seq), observationOrder: String(order), kind, site: kind.startsWith("join-") ? joinSite : createSite,
      threadToken: token, targetTid, parentTid, status: "0", ...(kind === "thread-create-end" || kind === "join-end" ? { libcThreadProvider: "glibc" } : {}),
    });
    const native: Row[] = [
      jRow("77", 1, 2, "thread-create-start", "17", "0", "77"), jRow("77", 2, 3, "thread-create-end", "17", "0", "77"),
      jRow("88", 1, 1, "thread-start", "17", "88", "77"), jRow("88", 2, 7, "thread-function-return", "17", "88", "77"),
      jRow("77", 3, 4, "join-start", "17", "0", "0"), jRow("77", 4, 5, "join-end", "17", "0", "0"),
      jRow("77", 5, 6, "thread-create-start", "18", "0", "77"), jRow("77", 6, 7, "thread-create-end", "18", "0", "77"),
      jRow("99", 1, 1, "thread-start", "18", "99", "77"), jRow("99", 2, 5, "thread-function-return", "18", "99", "77"),
      jRow("77", 7 + 2 * extraChildren, 8 + 2 * extraChildren, "join-start", "18", "0", "0"),
      jRow("77", 8 + 2 * extraChildren, 9 + 2 * extraChildren, "join-end", "18", "0", "0"),
    ];
    for (let i = 0; i < extraChildren; i++) {
      const token = String(19 + i), tid = String(100 + i);
      native.push(jRow("77", 7 + 2 * i, 8 + 2 * i, "thread-create-start", token, "0", "77"), jRow("77", 8 + 2 * i, 9 + 2 * i, "thread-create-end", token, "0", "77"),
        jRow(tid, 1, 1, "thread-start", token, tid, "77"), jRow(tid, 2, 5, "thread-function-return", token, tid, "77"),
        jRow("77", 9 + 2 * extraChildren + 2 * i, 10 + 2 * extraChildren + 2 * i, "join-start", token, "0", "0"),
        jRow("77", 10 + 2 * extraChildren + 2 * i, 11 + 2 * extraChildren + 2 * i, "join-end", token, "0", "0"));
    }
    native.sort((a, b) => a.tid !== b.tid ? a.tid!.localeCompare(b.tid!) : Number(BigInt(a.seq!) - BigInt(b.seq!)));
    const lines = (items: object[]) => items.map((i) => JSON.stringify(i)).join("\n") + "\n";
    return { trace: await open(bundle), evidence: recording, channels: { events: { text: lines(raw), truncated: false }, native: { text: lines(native), truncated: false } }, native, lines };
  }

  test("Connects join-to-create parent interval, keeps concurrent siblings unordered, and avoids anchor collisions", async () => {
    const { trace, evidence, channels } = await bridgeFixture(1);
    const graph = orderingGraph(trace, channels, evidence);
    const path = orderingPath(graph, "done", "use", { remaining: 100 });
    expect(path?.find((s) => s.kind === "thread-join")).toMatchObject({ threadHandoff: { token: "17" } });
    expect(path?.find((s) => s.kind === "thread-create")).toMatchObject({ threadHandoff: { token: "18" } });
    expect(orderingPath(graph, "done", "extra-0-use", { remaining: 100 })).not.toBeNull();
    expect(orderingPath(graph, "use", "extra-0-use", { remaining: 100 })).toBeNull();
    expect(heapChecks(trace, channels, evidence)["heap-use-after-free"]).toMatchObject({ status: "incomplete", findings: [] });

    // Anchor ID collision with event ID is avoided
    const colliding = structuredClone(trace.bundle);
    colliding.events.find((i) => i.id === "root-start")!.id = "native-thread-anchor-1";
    const colGraph = orderingGraph(await open(colliding), channels, evidence);
    expect(colGraph.anchors.has("native-thread-anchor-1")).toBe(false);
    expect(orderingPath(colGraph, "done", "extra-0-use", { remaining: 100 })).not.toBeNull();
  });

  test("Requires verified pthread provider, normal exit for closed join, and intact bridge handoffs", async () => {
    const { trace, evidence, channels, native, lines } = await bridgeFixture();

    // Missing provider receipt breaks ordering
    const stripped = native.map(({ libcThreadProvider: _p, ...r }) => r);
    const events = channels.events.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    delete events.find((r) => r.tid === "77" && r.kind === "threadstart").libcThreadProvider;
    const noProv = { events: { text: lines(events), truncated: false }, native: { text: lines(stripped), truncated: false } };
    expect(nativeAccessEvidence(trace, noProv)?.rootLibcProvider).toBe(false);
    expect(orderingPath(orderingGraph(trace, noProv, evidence), "done", "use", { remaining: 100 })).toBeNull();

    // Signaled termination withholds closed join while retaining creation edge
    const sig = structuredClone(trace.bundle);
    sig.supervisor.termination = "signaled";
    const sigGraph = orderingGraph(await open(sig), channels, evidence);
    expect(orderingPath(sigGraph, "done", "use", { remaining: 100 })).toBeNull();
    expect(orderingPath(sigGraph, "root-start", "use", { remaining: 100 })).not.toBeNull();

    // Missing join-end or mismatched token breaks bridge
    for (const kind of ["missing-join", "wrong-token"] as const) {
      const rows = structuredClone(native);
      const join = rows.find((i) => i.kind === "join-end" && i.threadToken === "17")!;
      if (kind === "wrong-token") join.threadToken = "999";
      const text = lines(rows.filter((i) => kind !== "missing-join" || i !== join));
      expect(orderingPath(orderingGraph(trace, { ...channels, native: { text, truncated: false } }, evidence), "done", "use", { remaining: 100 }), kind).toBeNull();
    }
  });
});
