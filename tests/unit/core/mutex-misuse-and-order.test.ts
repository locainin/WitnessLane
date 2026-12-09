// What: Tests native mutex custody, handoffs, misuse detection, and happens-before ordering.
// Why: Protects src/core/mutex/native/* and src/core/journal/records invariants without external services.
// Expected: Valid mutex histories produce exact findings/orderings; malformed, forged, or truncated journals fail closed.

import { describe, expect, test } from "bun:test";
import { RUST_PTHREAD_CUSTODY_PROFILE } from "../../../src/core/capture/compiler-inventory";
import { decodeNativeJournal, parseNativeObservations, type NativeObservation } from "../../../src/core/journal/records";
import { createPthreadMutexCustody, pthreadMutexCustodyFailures, unqualifiedPthreadMutexes } from "../../../src/core/mutex/native/custody";
import { nativeMutexHandoffs } from "../../../src/core/mutex/native/handoffs";
import { nativeMutexLinks } from "../../../src/core/mutex/native/order";
import { candidateOrderingGraph as orderingGraph } from "../../../src/core/ordering/candidates";
import { orderingPath } from "../../../src/core/ordering/graph";
import { orderedAddressPairs } from "../../../src/core/race/recorded/address-pairs";
import { analyzeRecordedDataRaces } from "../../../src/core/race/recorded/analyze";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { type ValidatedTrace } from "../../../src/core/trace";
import { analyzeRawMutexJournal } from "../../fixtures/core/mutex";
import { contextRecording, type RawNativeRow } from "../../fixtures/core/native";
import { event, fixture, open } from "../../fixtures/core/trace";

describe("Mutex custody and handoffs", () => {
  test("Qualifies C and Rust pthread custody with incremental parity", async () => {
    const base = { pid: "7", tid: "8", seq: "1", status: "0", lockId: "3", address: "4096", size: "40" };
    const init = { id: 1000001, kind: "pthread", language: "c", functionName: "worker", line: 1, column: 1,
      atomic: false, volatile: false, operation: "pthread_mutex_init", abi: "c", closedInitSite: "c-lock-init-1" } as const;
    const rustInit = { ...init, id: 2000001, language: "rust", closedInitSite: undefined, rustPthreadCustody: 1 } as const;
    const rustLock = { ...rustInit, id: 2000002, column: 2, operation: "pthread_mutex_lock" } as const;
    const rustDestroy = { ...rustInit, id: 2000005, column: 5, operation: "pthread_mutex_destroy" } as const;
    const evidence: NativeRecordingBundle = {
      schemaVersion: 3, timeline: await fixture(), reports: [], sourceFiles: [],
      output: { stdout: "", stderr: "", truncated: { stdout: false, stderr: false } },
      compilerObserver: { llvm: "23.1.5", passSha256: "a".repeat(64), bridgeSha256: "b".repeat(64) },
      compilerInventory: { sites: [init, rustInit, rustLock, rustDestroy], skipped: [], rustPthreadCustodyProfile: RUST_PTHREAD_CUSTODY_PROFILE },
    };
    const createdC: NativeObservation = { ...base, kind: "lock-created", site: "g-c-pthread-1000001", mode: "pthread-default" };
    const createdRust: NativeObservation = { ...base, lockId: "4", address: "8192", kind: "lock-created", site: "g-r-pthread-2000001", mode: "pthread-default", handoff: "normal-private-v1" };
    const rustReq: NativeObservation = { ...base, lockId: "4", address: "8192", kind: "lock-request", seq: "2", site: "g-r-pthread-2000002" };
    const failedDrop: NativeObservation = { ...base, lockId: "4", address: "8192", kind: "lock-destroy-failed", seq: "3", site: "g-r-pthread-2000005", status: "16" };

    expect([...unqualifiedPthreadMutexes([createdC])]).toEqual(["7:3"]);
    expect([...unqualifiedPthreadMutexes([createdC], evidence)]).toEqual([]);
    expect([...unqualifiedPthreadMutexes([createdC], { ...evidence, compilerObserver: undefined })]).toEqual(["7:3"]);
    expect([...unqualifiedPthreadMutexes([{ ...createdC, mode: "rust-std-mutex" }])]).toEqual([]);
    expect([...unqualifiedPthreadMutexes([createdRust, rustReq], evidence)]).toEqual([]);
    expect([...pthreadMutexCustodyFailures([createdRust, rustReq, failedDrop], evidence)])
      .toEqual([["7:4", { reason: "destruction-failed", site: failedDrop.site }]]);

    const incremental = createPthreadMutexCustody(evidence);
    const records = [createdC, createdRust, rustReq, { ...rustReq, seq: "4", site: "legacy" }];
    for (let i = 0; i < records.length; i++) {
      incremental.observe(records[i]!);
      expect(incremental.failures()).toEqual(pthreadMutexCustodyFailures(records.slice(0, i + 1), evidence));
    }
  });

  test("Matches delayed mutex handoffs and fails closed on damaged journals", () => {
    const common = { pid: "1", address: "100", size: "40", status: "0", lockId: "1" };
    const row = (kind: string, tid: string, seq: string, site: string, extra: RawNativeRow = {}): RawNativeRow =>
      ({ ...common, kind, tid, seq, site, observationOrder: seq, ...extra });
    const makeRows = (): RawNativeRow[] => [
      row("lock-created", "10", "1", "init", { mode: "pthread-default", handoff: "normal-private-v1" }),
      row("lock-request", "10", "2", "lock-a"),
      row("lock-acquired", "10", "3", "lock-a", { predecessorToken: "0" }),
      row("lock-release-start", "10", "4", "unlock-a", { releaseToken: "1" }),
      row("lock-request", "20", "1", "lock-b"),
      row("lock-acquired", "20", "2", "lock-b", { predecessorToken: "1" }),
      row("lock-release-start", "20", "3", "unlock-b", { releaseToken: "2" }),
      row("lock-released", "20", "4", "unlock-b", { releaseToken: "2" }),
      row("lock-released", "10", "5", "unlock-a", { releaseToken: "1" }),
    ];
    const inspect = (rows: RawNativeRow[], truncated = false) =>
      nativeMutexHandoffs(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", new Set(rows.map((r) => r.site!)), truncated);

    const valid = inspect(makeRows());
    expect(valid.status).toBe("qualified");
    expect(valid.edges).toMatchObject([{ lockId: "1", pid: "1", token: "1", release: { tid: "10", seq: "4" }, acquire: { tid: "20", seq: "2" } }]);
    expect(inspect(makeRows().reverse())).toEqual(valid);

    const mutations: Array<[(rows: RawNativeRow[]) => RawNativeRow[] | void, boolean]> = [
      [(rows) => rows.filter((r) => !(r.kind === "lock-released" && r.releaseToken === "1")), false],
      [(rows) => { rows.find((r) => r.kind === "lock-released" && r.releaseToken === "1")!.releaseToken = "2"; }, false],
      [(rows) => { rows.find((r) => r.kind === "lock-release-start" && r.releaseToken === "1")!.unowned = "1"; }, false],
      [(rows) => { rows[0]!.mode = "pthread-recursive"; }, false],
      [(rows) => { rows.push({ ...rows[0]!, seq: "6", observationOrder: "6", site: "init-b" }); }, false],
      [() => {}, true],
    ];
    for (const [mutate, truncated] of mutations) {
      const rows = makeRows();
      expect(inspect(mutate(rows) ?? rows, truncated)).toMatchObject({ status: "incomplete", edges: [] });
    }
  });
});

describe("Mutex misuse", () => {
  type Fields = Record<string, string>;
  const sites = new Set(["init", "lock", "unlock", "destroy", "thread"]);
  const lock = (kind: string, tid: number, seq: number, site: string, extra: Fields = {}): Fields => ({
    kind, site, pid: "1", tid: String(tid), seq: String(seq), observationOrder: String(seq),
    lockId: "1", address: "1024", size: "40", status: "0", ...extra,
  });
  const lines = (...rows: Fields[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const create = () => lock("lock-created", 1, 1, "init", { mode: "pthread-errorcheck" });
  const request = () => lock("lock-request", 1, 2, "lock");
  const acquired = () => lock("lock-acquired", 1, 3, "lock");
  const options = { pid: "1", truncated: false };
  const closedLifetime = { ...options, closedLifetimes: new Set(["destroy", "lock", "unlock"]) };

  test("Decodes rejected unlock with owner and owner cleanup", () => {
    const raw = lines(create(), request(), acquired(), lock("lock-release-start", 2, 1, "unlock"),
      lock("lock-release-failed", 2, 2, "unlock", { status: "1" }),
      lock("lock-release-start", 1, 4, "unlock"), lock("lock-released", 1, 5, "unlock"));
    expect(decodeNativeJournal(raw, sites, false)).toMatchObject({ status: "valid" });
    expect(analyzeRawMutexJournal(raw, sites, options).findings).toEqual([expect.objectContaining({
      checkId: "invalid-mutex-operation", subtype: "rejected-unlock", tid: "2", statusCode: "1",
      owner: { tid: "1", site: "lock", sequence: "3" },
      ownerRelease: { tid: "1", site: "unlock", sequence: "5" },
    })]);
  });

  test("Detects unowned attempt, rejected relock, destroy-busy, recursive depth, and coverage loss", () => {
    const normal = [{ ...create(), mode: "pthread-default", handoff: "normal-private-v1" }, request(), acquired()];
    const unowned = lines(...normal, lock("lock-release-start", 2, 1, "unlock", { unowned: "1" }));
    expect(analyzeRawMutexJournal(unowned, sites, { ...options, closedUnlocks: new Set(["unlock"]) }).findings)
      .toEqual([expect.objectContaining({ subtype: "unowned-unlock-attempt", sequence: "1" })]);
    expect(analyzeRawMutexJournal(unowned, sites, options).findings).toEqual([]);

    const relock = lines(create(), request(), acquired(), lock("lock-request", 1, 4, "lock"),
      lock("lock-failed", 1, 5, "lock", { status: "35" }));
    expect(analyzeRawMutexJournal(relock, sites, options).findings)
      .toEqual([expect.objectContaining({ subtype: "rejected-relock", statusCode: "35" })]);

    const busy = lines(create(), request(), acquired(), lock("lock-destroy-failed", 1, 4, "destroy", { status: "16" }));
    expect(analyzeRawMutexJournal(busy, sites, options)).toMatchObject({
      status: "incomplete", findings: [expect.objectContaining({ subtype: "destroy-busy", statusCode: "16" })],
    });

    const recursive = lines({ ...create(), mode: "pthread-recursive" }, request(), acquired(),
      lock("lock-request", 1, 4, "lock"), lock("lock-acquired", 1, 5, "lock"),
      lock("lock-release-start", 1, 6, "unlock"), lock("lock-released", 1, 7, "unlock"));
    expect(parseNativeObservations(recursive, sites)?.locks.get("1:1")).toMatchObject({ owner: { tid: 1 }, depth: 1 });

    const lost = lines(lock("lock-coverage-lost", 1, 1, "init", { status: "1" }));
    expect(analyzeRawMutexJournal(lost, sites, options)).toMatchObject({
      status: "incomplete", findings: [], reason: expect.stringContaining("coverage was lost"),
    });
  });

  test("Qualifies rejected unlock by mode and rejects ambiguous or malformed journals", () => {
    const start = lock("lock-release-start", 1, 2, "unlock");
    const finish = lock("lock-release-failed", 1, 3, "unlock", { status: "1" });
    for (const [mode, status, wanted] of [["pthread-errorcheck", "1", 1], ["pthread-normal", "1", 0], ["pthread-errorcheck", "22", 0]] as const) {
      expect(analyzeRawMutexJournal(lines({ ...create(), mode }, start, { ...finish, status }), sites, options).findings).toHaveLength(wanted);
    }

    const raw = lines(create(), start, finish);
    for (const key of ["status", "\\u0073tatus"]) {
      const dup = raw.replace('"status":"1"', `"${key}":"0","status":"1"`);
      expect(decodeNativeJournal(dup, sites, false)).toMatchObject({ status: "invalid", records: [] });
      expect(analyzeRawMutexJournal(dup, sites, options).findings).toEqual([]);
    }
    expect(analyzeRawMutexJournal(raw + '{"kind":', sites, { ...options, truncated: true }).findings).toHaveLength(1);
    expect(analyzeRawMutexJournal(raw + '{"kind":', sites, options).findings).toEqual([]);
    expect(analyzeRawMutexJournal(lines(start, create(), finish), sites, options).findings).toEqual([]);
  });

  test("Reports post-destroy operations, double destroy, and separates reinitialized lifetimes", () => {
    const afterDestroy = lines(create(), lock("lock-destroyed", 1, 2, "destroy"),
      lock("lock-release-start", 1, 3, "unlock"), lock("lock-release-failed", 1, 4, "unlock", { status: "1" }));
    expect(analyzeRawMutexJournal(afterDestroy, sites, closedLifetime).findings.map((f) => f.subtype)).toEqual(["operation-after-destroy"]);
    expect(analyzeRawMutexJournal(afterDestroy, sites, options).findings).toEqual([]);

    const einval = lines(create(), lock("lock-destroyed", 1, 2, "destroy"),
      lock("lock-request", 1, 3, "lock"), lock("lock-failed", 1, 4, "lock", { status: "22" }));
    expect(analyzeRawMutexJournal(einval, sites, options).findings.map((f) => [f.subtype, f.statusCode]))
      .toEqual([["operation-after-destroy", "22"]]);

    const doubleDestroy = lines(create(), lock("lock-destroyed", 1, 2, "destroy"), lock("lock-destroyed", 1, 3, "destroy"));
    expect(analyzeRawMutexJournal(doubleDestroy, sites, closedLifetime).findings.map((f) => [f.subtype, f.sequence]))
      .toEqual([["operation-after-destroy", "3"]]);

    const reinit = lines(create(), lock("lock-destroyed", 1, 2, "destroy"),
      lock("lock-created", 1, 3, "init", { lockId: "2", mode: "pthread-errorcheck" }),
      lock("lock-request", 1, 4, "lock", { lockId: "2" }), lock("lock-acquired", 1, 5, "lock", { lockId: "2" }),
      lock("lock-release-start", 1, 6, "unlock", { lockId: "2" }), lock("lock-released", 1, 7, "unlock", { lockId: "2" }),
      lock("lock-destroyed", 1, 8, "destroy", { lockId: "2" }));
    expect(analyzeRawMutexJournal(reinit, sites, closedLifetime).findings).toEqual([]);
  });
});

describe("Mutex ordering", () => {
  function candidatePairs(trace: ValidatedTrace, evidence: NativeRecordingBundle) {
    return orderedAddressPairs(trace, orderingGraph(trace, evidence.rawChannels, evidence));
  }

  async function handoffFixture() {
    const { bundle, channels, trace: original } = await contextRecording();
    bundle.events.find((e) => e.id === "e5")!.memory = { address: "1000", widthBytes: 8, phase: "after" };
    const events = bundle.events.map((e) => {
      const tid = bundle.threads.find((t) => t.id === e.threadId)!.nativeId;
      const orders = tid === "1" ? [4, 5, 6, 9, 10, 11, 12, 13] : [1, 4, 5, 8];
      return { pid: bundle.process.nativeId, tid, seq: e.sequence, observationOrder: String(orders[Number(e.sequence) - 1]),
        kind: e.kind, site: e.siteId, value: e.value, extra: e.memory?.address };
    });
    const common = { pid: "77", site: "s1", status: "0", lockId: "1", address: "512", size: "40" };
    const native: RawNativeRow[] = [
      { ...common, site: "g-c-pthread-1000001", tid: "1", seq: "1", observationOrder: "1", kind: "lock-created", mode: "pthread-normal", handoff: "normal-private-v1" },
      { ...common, tid: "1", seq: "2", observationOrder: "2", kind: "lock-request" },
      { ...common, tid: "1", seq: "3", observationOrder: "3", kind: "lock-acquired", predecessorToken: "0" },
      { ...common, tid: "1", seq: "4", observationOrder: "7", kind: "lock-release-start", releaseToken: "1" },
      { ...common, tid: "2", seq: "1", observationOrder: "2", kind: "lock-request" },
      { ...common, tid: "2", seq: "2", observationOrder: "3", kind: "lock-acquired", predecessorToken: "1" },
      { ...common, tid: "2", seq: "3", observationOrder: "6", kind: "lock-release-start", releaseToken: "2" },
      { ...common, tid: "2", seq: "4", observationOrder: "7", kind: "lock-released", releaseToken: "2" },
      { ...common, tid: "1", seq: "5", observationOrder: "8", kind: "lock-released", releaseToken: "1" },
    ];
    const serialize = (items: object[]) => items.map((i) => JSON.stringify(i)).join("\n") + "\n";
    channels.events.text = serialize(events);
    channels.native.text = serialize(native);
    return { trace: { ...await open(bundle), envelope: original.envelope }, bundle, channels, events, native, serialize };
  }

  test("Maps qualified handoff witness and fails closed on damaged evidence", async () => {
    const { trace, bundle, channels, native, events, serialize } = await handoffFixture();
    expect(orderingPath(orderingGraph(await open(bundle)), "e5", "e4", { remaining: 100 })).toBeNull();
    const path = orderingPath(orderingGraph(trace, channels), "e1", "e9", { remaining: 100 });
    expect(path?.map((s) => s.kind)).toEqual(["thread", "mutex-handoff", "thread"]);
    expect(path?.[1]?.handoff).toMatchObject({ lockId: "1", token: "1" });

    // Truncated native journal
    expect(orderingPath(orderingGraph(trace, { ...channels, native: { ...channels.native, truncated: true } }), "e5", "e4", { remaining: 100 })).toBeNull();
    // Forged predecessor token
    const forged = structuredClone(native);
    forged.find((i) => i.kind === "lock-acquired" && i.tid === "2")!.predecessorToken = "2";
    expect(orderingPath(orderingGraph(trace, { ...channels, native: { text: serialize(forged), truncated: false } }), "e5", "e4", { remaining: 100 })).toBeNull();
    // Missing custody site
    const uncustodied = structuredClone(native);
    uncustodied.find((i) => i.kind === "lock-created")!.site = "s1";
    expect(nativeMutexLinks(trace, { ...channels, native: { text: serialize(uncustodied), truncated: false } })).toHaveLength(0);
    // Altered raw event value
    const altered = structuredClone(events);
    altered.find((e) => e.tid === "1" && e.seq === "3")!.value = "4";
    expect(orderingPath(orderingGraph(trace, { ...channels, events: { text: serialize(altered), truncated: false } }), "e5", "e4", { remaining: 100 })).toBeNull();
  });

  test("Evaluates ordered conflict pairs and requires overlap and atomicity", async () => {
    const { bundle, channels, events, trace, serialize } = await handoffFixture();
    const first = bundle.events.find((i) => i.id === "e5")!;
    const second = bundle.events.find((i) => i.id === "e4")!;
    first.kind = "valuewrite";
    first.memory!.atomicity = "non-atomic";
    second.memory!.atomicity = "non-atomic";
    events.find((i) => i.tid === "1" && i.seq === first.sequence)!.kind = "valuewrite";
    channels.events.text = serialize(events);
    const evidence: NativeRecordingBundle = { ...trace.envelope, timeline: bundle, rawChannels: channels };

    expect(candidatePairs(await open(bundle), evidence)).toMatchObject({ count: 1, mutexOrdered: true });
    expect(analyzeRecordedDataRaces(await open(bundle), evidence)).toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });

    // Non-overlapping address yields 0 conflict pairs
    second.memory!.address = "1008";
    events.find((i) => i.tid === "2" && i.seq === second.sequence)!.extra = "1008";
    channels.events.text = serialize(events);
    expect(candidatePairs(await open(bundle), evidence).count).toBe(0);
  });

  test("Rejects ordering cycle between join and mutex handoff", async () => {
    const { bundle, channels, native, trace: original, serialize } = await handoffFixture();
    const first = bundle.events.find((i) => i.id === "e5")!;
    const second = bundle.events.find((i) => i.id === "e4")!;
    first.kind = "valuewrite";
    first.memory!.atomicity = "non-atomic";
    second.memory!.atomicity = "non-atomic";
    for (const item of bundle.events) if (item.threadId === "t1" && BigInt(item.sequence) >= 3n) {
      item.sequence = (BigInt(item.sequence) + 1n).toString();
    }
    bundle.events.push(event("joined", "t1", "3", "500", "joincomplete", "s2", "c1", { joinedThreadId: "t2" }));
    bundle.events.push(event("worker-end", "t2", "5", "1000", "threadend", null, null));
    bundle.relations = [{ beforeId: "worker-end", afterId: "joined", kind: "join" }];
    const raw = bundle.events.map((item) => {
      const tid = bundle.threads.find((t) => t.id === item.threadId)!.nativeId;
      const orders = tid === "1" ? [4, 5, 6, 7, 10, 11, 12, 13, 14] : [1, 4, 5, 8, 9];
      return { pid: bundle.process.nativeId, tid, seq: item.sequence, observationOrder: String(orders[Number(item.sequence) - 1]),
        kind: item.kind, site: item.siteId, value: item.joinedThreadId ? bundle.threads.find((t) => t.id === item.joinedThreadId)!.nativeId : item.value,
        extra: item.memory?.address };
    });
    native.find((i) => i.kind === "lock-release-start" && i.tid === "1")!.observationOrder = "8";
    native.find((i) => i.kind === "lock-released" && i.tid === "1")!.observationOrder = "9";
    channels.events.text = serialize(raw);
    channels.native.text = serialize(native);
    const trace = { ...await open(bundle), envelope: original.envelope };
    const graph = orderingGraph(trace, channels);
    expect(orderingPath(graph, "e4", "e5", { remaining: 100 })).not.toBeNull();
    expect(orderingPath(graph, "e5", "e4", { remaining: 100 })).toBeNull();
  });
});
