// What: Tests native journal history and recorded mutex journals (Journal history, Recorded mutex journal).
// Why: Protects the src/core/journal/history, src/core/recording/index, src/core/review/recording invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { completedLockRequests, decodeNativeJournal } from "../../../src/core/journal/records";
import { nativeHistory } from "../../../src/core/journal/history";
import { readRecording } from "../../../src/core/recording/index";
import { reviewRecording } from "../../../src/core/review/recording";
import { mutexRecording } from "../../fixtures/core/mutex";

describe("Journal history", () => {
  const sites = new Set(["site"]);

  function journal() {
    const rows: object[] = [];
    const sequences = new Map<number, number>();
    function emit(tid: number, extra: object) {
      const seq = (sequences.get(tid) ?? 0) + 1;
      sequences.set(tid, seq);
      rows.push({ pid: "1", tid: String(tid), seq: String(seq), site: "site", status: "0", ...extra });
    }
    function thread(tid: number, kind: "thread-start" | "thread-function-return") {
      emit(tid, { kind, threadToken: String(tid), targetTid: String(tid), parentTid: "1" });
    }
    function lock(tid: number, id: number, kind: string, extra: object = {}) {
      emit(tid, { kind, lockId: String(id), address: String((id === 5 ? 1 : id) * 64), size: "40", ...extra });
    }
    function create(id: number) { lock(1, id, "lock-created", { mode: "pthread-normal" }); }
    function acquire(tid: number, id: number) { lock(tid, id, "lock-request"); lock(tid, id, "lock-acquired"); }
    function releaseStart(tid: number, id: number) { lock(tid, id, "lock-release-start"); }
    function release(tid: number, id: number) { releaseStart(tid, id); lock(tid, id, "lock-released"); }
    function nested(tid: number, first: number, next: number) {
      acquire(tid, first); acquire(tid, next);
      release(tid, next); release(tid, first);
    }
    const text = () => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    return { create, nested, thread, acquire, release, releaseStart, emit, lock, text };
  }

  test("counts only completed lock histories", () => {
    const j = journal();
    const count = (truncated = false) => completedLockRequests(decodeNativeJournal(j.text(), sites, truncated));
    j.create(1);
    j.acquire(2, 1);
    expect(count()).toBe(0);
    j.release(2, 1);
    expect(count()).toBe(1);
    expect(count(true)).toBe(0);
    // A busy nonblocking attempt resolves immediately and cannot leave a waiter
    j.lock(3, 1, "lock-try-request");
    j.lock(3, 1, "lock-failed", { status: "16" });
    expect(count()).toBe(1);
    j.lock(3, 1, "lock-request");
    expect(count()).toBe(0);
    j.lock(3, 1, "lock-failed", { status: "1" });
    expect(count()).toBe(0);
  });

  test("opposite lock order risk", () => {
    const j = journal();
    j.create(1); j.create(2);
    j.thread(2, "thread-start"); j.thread(3, "thread-start");
    j.nested(2, 1, 2); j.nested(3, 2, 1);
    j.thread(3, "thread-function-return"); j.thread(2, "thread-function-return");
    const result = nativeHistory(j.text(), sites);
    expect(result?.orders).toEqual([{
      kind: "potential-lock-order",
      forward: { threadId: "1:2", outer: "1:1", inner: "1:2", outerSite: "site", innerSite: "site" },
      reverse: { threadId: "1:3", outer: "1:2", inner: "1:1", outerSite: "site", innerSite: "site" },
    }]);
  });

  test("Includes cleanup in thread overlap", () => {
    const j = journal();
    j.create(1); j.create(2);
    j.thread(2, "thread-start"); j.thread(3, "thread-start");
    j.nested(3, 2, 1);
    j.thread(2, "thread-function-return");
    j.nested(2, 1, 2);
    j.thread(3, "thread-function-return");
    expect(nativeHistory(j.text(), sites)?.orders).toHaveLength(1);
  });

  test.each(["same-thread", "serialized", "common-guard", "reused-storage"] as const)("suppresses %s historical pair", (mode) => {
    const j = journal();
    j.create(1); j.create(2); j.create(4);
    j.thread(2, "thread-start");
    if (mode !== "serialized") j.thread(3, "thread-start");
    if (mode === "common-guard") j.acquire(2, 4);
    j.nested(2, 1, 2);
    if (mode === "common-guard") j.release(2, 4);
    if (mode === "serialized") { j.thread(2, "thread-function-return"); j.thread(3, "thread-start"); }
    if (mode === "reused-storage") {
      j.lock(1, 1, "lock-destroyed");
      j.lock(1, 5, "lock-created", { mode: "pthread-normal", address: "64" });
    }
    const second = mode === "same-thread" ? 2 : 3;
    if (mode === "common-guard") j.acquire(second, 4);
    j.nested(second, 2, mode === "reused-storage" ? 5 : 1);
    if (mode === "common-guard") j.release(second, 4);
    expect(nativeHistory(j.text(), sites)?.orders).toEqual([]);
  });

  test("pending join result", () => {
    const j = journal();
    j.thread(2, "thread-start");
    const join = { threadToken: "2", targetTid: "2", parentTid: "0" };
    j.emit(1, { ...join, kind: "join-start" });
    expect(nativeHistory(j.text(), sites)?.joins).toEqual([
      { threadId: "1:1", targetThreadId: "1:2", siteId: "site", status: "pending" },
    ]);
    j.thread(2, "thread-function-return");
    j.emit(1, { ...join, kind: "join-end" });
    expect(nativeHistory(j.text(), sites)?.joins[0]?.status).toBe("completed");
    expect(nativeHistory(j.text().slice(0, -1), sites)).toBeNull();
  });

  test("later guard ordering", () => {
    const j = journal();
    j.create(1); j.create(2); j.create(4);
    j.thread(2, "thread-start"); j.thread(3, "thread-start");
    j.acquire(2, 1); j.acquire(2, 4); j.acquire(2, 2);
    j.release(2, 2); j.release(2, 4); j.release(2, 1);
    j.acquire(3, 4); j.nested(3, 2, 1); j.release(3, 4);
    const orders = nativeHistory(j.text(), sites)?.orders;
    expect(orders?.some((order) => order.forward.outer === "1:1" && order.forward.inner === "1:2")).toBe(true);
  });

  test("pending request owners", () => {
    const j = journal();
    j.create(1); j.create(2);
    j.acquire(2, 1); j.acquire(3, 2);
    j.lock(2, 2, "lock-request"); j.lock(3, 1, "lock-request");
    expect(nativeHistory(j.text(), sites)?.pendingLocks).toEqual([
      { threadId: "1:2", lockId: "1:2", mode: "pthread-normal", requestSite: "site", requestPosition: 7,
        owner: { threadId: "1:3", acquisitionSite: "site", acquisitionPosition: 6 } },
      { threadId: "1:3", lockId: "1:1", mode: "pthread-normal", requestSite: "site", requestPosition: 8,
        owner: { threadId: "1:2", acquisitionSite: "site", acquisitionPosition: 4 } },
    ]);
  });

  test("Unqualified pending owner", () => {
    const j = journal();
    j.create(1); j.acquire(2, 1); j.lock(3, 1, "lock-request");
    const history = nativeHistory(j.text(), sites, new Set(["1:1"]));
    expect(history?.pendingLocks[0]?.owner).toBeNull();
  });

  test("Uncertain release guards", () => {
    const j = journal();
    j.create(1); j.create(2); j.create(3);
    j.thread(2, "thread-start"); j.thread(3, "thread-start");
    j.acquire(2, 1); j.lock(4, 1, "lock-release-start");
    j.nested(2, 2, 3); j.release(2, 1);
    j.nested(3, 3, 2); j.nested(3, 2, 1);
    const orders = nativeHistory(j.text(), sites)?.orders;
    expect(orders?.map(({ forward }) => [forward.outer, forward.inner])).toEqual([["1:2", "1:3"]]);
  });

  test("completed ownership expires", () => {
    const j = journal();
    j.create(1); j.acquire(2, 1); j.lock(3, 1, "lock-request");
    j.release(2, 1);
    expect(nativeHistory(j.text(), sites)?.pendingLocks).toEqual([
      { threadId: "1:3", lockId: "1:1", mode: "pthread-normal", requestSite: "site", requestPosition: 4, owner: null },
    ]);
    j.lock(3, 1, "lock-acquired");
    expect(nativeHistory(j.text(), sites)?.pendingLocks).toEqual([]);
    j.release(3, 1); j.lock(3, 1, "lock-request"); j.lock(3, 1, "lock-failed", { status: "1" });
    expect(nativeHistory(j.text(), sites)?.pendingLocks).toEqual([]);
  });

  test("concurrent unlock completion", () => {
    const j = journal();
    j.create(1); j.acquire(2, 1); j.releaseStart(2, 1);
    j.acquire(3, 1);
    j.lock(2, 1, "lock-released");
    j.lock(4, 1, "lock-request");
    expect(nativeHistory(j.text(), sites)?.pendingLocks).toEqual([
      { threadId: "1:4", lockId: "1:1", mode: "pthread-normal", requestSite: "site", requestPosition: 8,
        owner: { threadId: "1:3", acquisitionSite: "site", acquisitionPosition: 6 } },
    ]);
  });

  test("unlock completion identity", () => {
    const j = journal();
    j.create(1); j.acquire(2, 1); j.releaseStart(2, 1);
    j.lock(3, 1, "lock-released");
    expect(nativeHistory(j.text(), sites)).toBeNull();
  });

  test("cutoff request ownership", () => {
    const j = journal();
    j.create(1); j.create(2);
    j.acquire(2, 2); j.lock(3, 1, "lock-request");
    expect(nativeHistory(j.text(), sites)?.pendingLocks[0]?.owner).toBeNull();
    j.acquire(2, 1);
    expect(nativeHistory(j.text(), sites)?.pendingLocks[0]?.owner).toEqual({ threadId: "1:2", acquisitionSite: "site", acquisitionPosition: 7 });
  });

  test("reacquisition journal position", () => {
    const j = journal();
    j.create(1); j.acquire(2, 1); j.release(2, 1); j.acquire(2, 1); j.lock(3, 1, "lock-request");
    const request = nativeHistory(j.text(), sites)?.pendingLocks[0];
    expect(request?.requestPosition).toBe(8);
    expect(request?.owner?.acquisitionPosition).toBe(7);
  });

  test.each([
    ["pthread-normal", true], ["pthread-default", true], ["rust-std-mutex", true],
    ["pthread-recursive", false], ["pthread-errorcheck", false], ["pthread-unknown", false],
  ] as const)("pending request eligibility %s", (mode, qualified) => {
    const j = journal();
    j.lock(1, 1, "lock-created", { mode }); j.lock(2, 1, "lock-request");
    expect(nativeHistory(j.text(), sites)?.pendingLocks).toHaveLength(qualified ? 1 : 0);
  });

  test("incomplete journal evidence", () => {
    const j = journal();
    j.create(1); j.lock(2, 1, "lock-request");
    const rows = j.text().trimEnd().split("\n").map((row) => JSON.parse(row));
    const invalid = [
      j.text().slice(0, -1),
      rows.map((row, index) => JSON.stringify(index === 1 ? { ...row, seq: "2" } : row)).join("\n") + "\n",
      rows.map((row, index) => JSON.stringify(index === 1 ? { ...row, address: "128" } : row)).join("\n") + "\n",
      rows.map((row, index) => JSON.stringify(index === 1 ? { ...row, kind: "lock-acquired" } : row)).join("\n") + "\n",
      rows.map((row, index) => JSON.stringify(index === 1 ? { ...row, site: "unknown" } : row)).join("\n") + "\n",
    ];
    for (const raw of invalid) expect(nativeHistory(raw, sites)).toBeNull();
  });

  test("bounded pending requests", () => {
    const j = journal();
    j.create(1);
    for (let tid = 2; tid < 35; tid++) j.lock(tid, 1, "lock-request");
    const history = nativeHistory(j.text(), sites);
    expect(history?.pendingLocks).toHaveLength(32);
    expect(history?.limited).toBe(true);
  });

  test("retained cross-lock requests", async () => {
    const capture = JSON.parse(await readFile("tests/fixtures/recordings/cli-lock-order.json", "utf8"));
    const raw = capture.rawChannels.native.text as string;
    const captureSites = new Set<string>(capture.timeline.siteMap.map((item: { id: string }) => item.id));
    expect(nativeHistory(raw, captureSites)?.pendingLocks).toEqual([
      { threadId: "1377550:1377550", lockId: "1377550:2", mode: "rust-std-mutex", requestSite: "r-lock-request-1515", requestPosition: 9,
        owner: { threadId: "1377550:1377552", acquisitionSite: "r-lock-request-1849", acquisitionPosition: 7 } },
      { threadId: "1377550:1377552", lockId: "1377550:1", mode: "pthread-default", requestSite: "c-lock-request-410", requestPosition: 8,
        owner: { threadId: "1377550:1377550", acquisitionSite: "c-lock-request-638", acquisitionPosition: 3 } },
    ]);
  });

  test("resolved join target", () => {
    const j = journal();
    j.thread(2, "thread-start");
    j.emit(1, { kind: "join-start", threadToken: "2", targetTid: "0", parentTid: "0" });
    j.thread(2, "thread-function-return");
    j.emit(1, { kind: "join-end", threadToken: "2", targetTid: "2", parentTid: "0" });
    expect(nativeHistory(j.text(), sites)?.joins).toEqual([
      { threadId: "1:1", targetThreadId: "1:2", siteId: "site", status: "completed" },
    ]);

    const conflict = journal();
    conflict.thread(2, "thread-start");
    conflict.emit(1, { kind: "join-start", threadToken: "2", targetTid: "0", parentTid: "0" });
    conflict.thread(2, "thread-function-return");
    conflict.emit(1, { kind: "join-end", threadToken: "2", targetTid: "9", parentTid: "0" });
    expect(nativeHistory(conflict.text(), sites)?.joins).toEqual([
      { threadId: "1:1", targetThreadId: null, siteId: "site", status: "completed" },
    ]);
  });

  test("detects main-thread lock-order inversion without root thread-start", () => {
    const j = journal();
    j.create(1); j.create(2);
    j.thread(2, "thread-start");
    j.nested(1, 1, 2);
    j.nested(2, 2, 1);
    j.thread(2, "thread-function-return");
    const orders = nativeHistory(j.text(), sites)?.orders ?? [];
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      kind: "potential-lock-order",
      forward: { threadId: "1:1", outer: "1:1", inner: "1:2" },
      reverse: { threadId: "1:2", outer: "1:2", inner: "1:1" },
    });
  });
});

describe("Recorded mutex journal", () => {
  test("Withholds ambiguous mutex diagnostics", async () => {
    const input = await mutexRecording(true);
    const raw = input.rawChannels!.native.text;
    const rows = raw.trimEnd().split("\n");
    const failure = rows.findIndex((row) => row.includes('"kind":"lock-release-failed"'));
    if (failure < 0) throw new Error("Expected a rejected unlock");
    const reviewed = async () => {
      const recording = await readRecording(JSON.stringify(input));
      return { recording, findings: reviewRecording(recording).findings.filter((item) =>
        item.kind === "native" && item.checkId === "invalid-mutex-operation") };
    };
    expect((await reviewed()).findings).toHaveLength(1);
    for (const key of ["status", "\\u0073tatus"]) {
      const changed = [...rows];
      changed[failure] = changed[failure]!.replace('"status":"1"', `"${key}":"0","status":"1"`);
      expect(changed[failure]).not.toBe(rows[failure]);
      const text = changed.join("\n") + "\n";
      input.rawChannels!.native = { text, truncated: false };
      const result = await reviewed();
      expect(result.findings).toEqual([]);
      expect(result.recording.native?.envelope.rawChannels?.native.text).toBe(text);
    }
    // The existing journal contract keeps complete records before a partial tail
    input.rawChannels!.native = { text: raw + '{"status":', truncated: true };
    expect((await reviewed()).findings).toHaveLength(1);
  });
});
