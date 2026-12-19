// What: Tests native wait-cycle analysis, linked/sampled wait recordings, futex snapshots, custody rejections, and truncation parity.
// Why: Protects src/core/wait/native/*, src/core/journal/records, and wait recording validation invariants without external services.
// Expected: Verified cycles and open wait chains pass; malformed, forged, truncated, or contradictory wait evidence fails closed.

import { describe, expect, test } from "bun:test";
import { decodeNativeJournal, parseNativeObservations } from "../../../src/core/journal/records";
import { waitReportCycleCandidates } from "../../../src/core/mutex/native/custody";
import { recordedDeadlockCandidates, recordedDeadlockQualification } from "../../fixtures/qualification/mutex/deadlock";
import { readRecording } from "../../../src/core/recording/index";
import { assessRetainedNativeWaitSample } from "../../../src/core/recording/native";
import { reviewRecording } from "../../../src/core/review/recording";
import { sha256 } from "../../../src/core/trace";
import { type NativeWaitEvidence, analyzeNativeWait, analyzeNativeWaitCycles, assessNativeWaitSample, hasNativeCycle, hasObservedNativeCycle, parseNativeWaitReport } from "../../../src/core/wait/native/analysis";
import { WaitCustodyRejectionSchema, waitCustodyRejection } from "../../../src/core/wait/native/custody-rejections";
import { matchesFutexRange, parseFutexWait } from "../../../src/core/wait/native/snapshot";
import { analyzeRawMutexJournal, deadlockRecording } from "../../fixtures/core/mutex";
import { futexCall as call, linkedWait, linkedWaitRecording, nativeWaitFixture as evidence, nativeWaitSites as sites, openWaitChain, twoWaitCycles } from "../../fixtures/core/waits";

describe("Wait analysis & cycles", () => {
  function editProbe(input: NativeWaitEvidence, index: number, change: Record<string, unknown>): void {
    const records = input.probes.trimEnd().split("\n").map((l) => JSON.parse(l));
    Object.assign(records[index], change);
    input.probes = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  }

  function selfWait(): NativeWaitEvidence {
    const item = evidence();
    const records = item.probes.trimEnd().split("\n").slice(0, 3);
    records.push(JSON.stringify({ kind: "lock-request", site: "wait-a", pid: "100", tid: "101", seq: "4", lockId: "1", address: "4096", size: "40", status: "0" }));
    item.probes = records.join("\n") + "\n";
    item.snapshot.tasks = item.snapshot.tasks.slice(0, 2);
    item.snapshot.before = item.snapshot.before.slice(0, 2);
    item.snapshot.tasks[1]!.syscall = item.snapshot.before[1]!.syscall = call("0x1000");
    item.futexWords = [{ pid: 100, tid: 101, address: "4096", word: 2 }];
    return item;
  }

  test("Detects mutex cycles, self-waits, disjoint cycles, and rejects forged or non-blocking evidence", () => {
    const cycle = analyzeNativeWait(evidence(), sites);
    expect(cycle?.edges.map(({ waiterTid, ownerTid, mode }) => [waiterTid, ownerTid, mode])).toEqual([
      [101, 102, "rust-std-mutex"],
      [102, 101, "pthread-default"],
    ]);

    // Self-wait works for normal/default but not recursive/errorcheck
    expect(analyzeNativeWait(selfWait(), sites)?.edges.map(({ waiterTid, ownerTid }) => [waiterTid, ownerTid])).toEqual([[101, 101]]);
    for (const mode of ["pthread-recursive", "pthread-errorcheck", "pthread-unknown"]) {
      const sw = selfWait(); editProbe(sw, 0, { mode });
      expect(analyzeNativeWait(sw, sites)).toBeNull();
    }

    // Disjoint cycles and custody filtering
    const disjoint = twoWaitCycles();
    expect(analyzeNativeWaitCycles(disjoint, sites).map(({ edges }) => edges.map(({ waiterTid }) => waiterTid))).toEqual([[101, 102], [103]]);
    const observed = parseNativeObservations(disjoint.probes, sites)!;
    expect(hasObservedNativeCycle(observed, new Set(["100:1"]))).toBe(true);
    expect(hasObservedNativeCycle(observed, new Set(["100:1", "100:3"]))).toBe(false);

    // Forged / malformed / non-blocking cases fail closed
    const invalid: Array<(item: NativeWaitEvidence) => void> = [
      (i) => { i.streamComplete = false as true; },
      (i) => editProbe(i, 7, { site: "unknown" }),
      (i) => editProbe(i, 7, { kind: "lock-try-request" }),
      (i) => { i.snapshot.tasks[1]!.state = "Z"; },
      (i) => { i.snapshot.before[1]!.wchan = "running"; },
      (i) => { i.snapshot.tasks[1]!.syscall = call("0x3000"); },
      (i) => { i.futexWords[0]!.word = 0; },
      (i) => { i.futexWords[0]!.pid = 200; },
    ];
    for (const mutate of invalid) {
      const item = evidence(); mutate(item);
      expect(analyzeNativeWait(item, sites)).toBeNull();
    }
  });

  test("A sleeping condition waiter cannot hide a later owner", () => {
    const sample = evidence();
    const rows = sample.probes.trimEnd().split("\n").map((line) => JSON.parse(line));
    rows[0].handoff = "normal-private-v1";
    rows[2].predecessorToken = "1";
    // Thread 103 is still inside the wait when 101 and 102 deadlock
    const waiter = { ...rows[1], tid: "103" };
    rows.splice(1, 0, { ...waiter, seq: "1" },
      { ...waiter, seq: "2", kind: "lock-acquired", predecessorToken: "0" },
      { ...waiter, seq: "3", kind: "lock-release-start", releaseToken: "1" });
    sample.probes = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    expect(analyzeNativeWait(sample, sites)?.edges.map((edge) => edge.ownerTid)).toEqual([102, 101]);
    // A conflicting predecessor cannot establish a change of ownership
    editProbe(sample, 5, { predecessorToken: "2" });
    expect(analyzeNativeWait(sample, sites)).toBeNull();
  });

  test("Detects mixed mutex and thread-join wait cycle and rejects completed/returned joins", () => {
    const joinFutex = "202 0x4000 0x89 0x2 0x0 0x0 0xffffffff 0x0 0x0";
    const mutexFutex = "202 0x1000 0x80 0x2 0x0 0x0 0x0 0x0 0x0";
    const baseRecords = [
      { kind: "lock-created", site: "lock-a", pid: "100", tid: "101", seq: "1", lockId: "1", address: "4096", size: "40", status: "0", mode: "pthread-default" },
      { kind: "lock-request", site: "lock-a", pid: "100", tid: "101", seq: "2", lockId: "1", address: "4096", size: "40", status: "0" },
      { kind: "lock-acquired", site: "lock-a", pid: "100", tid: "101", seq: "3", lockId: "1", address: "4096", size: "40", status: "0" },
      { kind: "thread-start", site: "lock-b", pid: "100", tid: "102", seq: "1", threadToken: "1", targetTid: "102", parentTid: "101", status: "0" },
      { kind: "lock-request", site: "wait-a", pid: "100", tid: "102", seq: "2", lockId: "1", address: "4096", size: "40", status: "0" },
      { kind: "join-start", site: "wait-b", pid: "100", tid: "101", seq: "4", threadToken: "1", targetTid: "102", parentTid: "0", status: "0" },
    ];
    const sample = (records: object[]): NativeWaitEvidence => ({
      schemaVersion: 1, probes: `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, streamComplete: true,
      snapshot: {
        pid: 100, architecture: "x64",
        before: [{ pid: 100, tid: 100, state: "S", wchan: "0", syscall: "running" },
          { pid: 100, tid: 101, state: "S", wchan: "futex_do_wait", syscall: joinFutex },
          { pid: 100, tid: 102, state: "S", wchan: "futex_do_wait", syscall: mutexFutex }],
        tasks: [{ pid: 100, tid: 100, state: "T", wchan: "do_signal_stop", syscall: "running" },
          { pid: 100, tid: 101, state: "T", wchan: "do_signal_stop", syscall: joinFutex },
          { pid: 100, tid: 102, state: "T", wchan: "do_signal_stop", syscall: mutexFutex }],
      },
      futexWords: [{ pid: 100, tid: 102, address: "4096", word: 2 }],
    });

    expect(analyzeNativeWait(sample(baseRecords), sites)?.edges.map((e) => e.mode).sort()).toEqual(["pthread-default", "thread-join"]);
    expect(analyzeNativeWait(sample([...baseRecords, { kind: "join-end", site: "wait-b", pid: "100", tid: "101", seq: "5", threadToken: "1", targetTid: "102", parentTid: "0", status: "0" }]), sites)).toBeNull();
    expect(analyzeNativeWait(sample([...baseRecords.slice(0, 4), { kind: "thread-function-return", site: "lock-b", pid: "100", tid: "102", seq: "2", threadToken: "1", targetTid: "102", parentTid: "101", status: "0" }, baseRecords[5]!]), sites)).toBeNull();
  });

  test("Handles journal rejections, Rust observation epochs, coverage loss, and custody bounds", () => {
    type Fields = Record<string, string>;
    const allSites = new Set([...sites, "init", "lock", "unlock", "destroy"]);
    const row = (kind: string, tid: number, seq: number, site: string, extra: Fields = {}): Fields => ({
      kind, site, pid: "100", tid: String(tid), seq: String(seq), lockId: "3", address: "12288", size: "40", status: "0", ...extra,
    });
    const raw = (...items: Fields[]) => items.map((i) => JSON.stringify(i)).join("\n") + "\n";

    // Pending unlock withholds owner while preserving unrelated cycle
    const item = evidence();
    const setup = [row("lock-created", 103, 1, "init", { mode: "pthread-errorcheck" }), row("lock-request", 103, 2, "lock"), row("lock-acquired", 103, 3, "lock")];
    item.probes = raw(...setup, row("lock-release-start", 104, 1, "unlock")) + item.probes;
    expect(parseNativeObservations(item.probes, allSites)?.locks.get("100:3")?.owner).toBeNull();
    expect(hasNativeCycle(item.probes, allSites)).toBe(true);

    // Rust observation-ended epoch permits safe lock reuse at same address
    const rFirst = row("lock-created", 103, 1, "init", { mode: "rust-std-mutex", size: "4" });
    const rEv = (kind: string, seq: number, extra: Fields = {}) => row(kind, 103, seq, "lock", { size: "4", ...extra });
    const ended = [rFirst, rEv("lock-request", 2), rEv("lock-acquired", 3), rEv("lock-release-start", 4), rEv("lock-released", 5), rEv("lock-observation-end", 6)];
    expect(parseNativeObservations(raw(...ended, rEv("lock-request", 7)), allSites)).toBeNull();
    const reused = parseNativeObservations(raw(...ended, rEv("lock-created", 7, { lockId: "4", mode: "rust-std-mutex" }), rEv("lock-request", 8, { lockId: "4" }), rEv("lock-acquired", 9, { lockId: "4" })), allSites);
    expect(reused?.locks.get("100:3")?.state).toBe("observation-ended");
    expect(reused?.locks.get("100:4")?.owner).toEqual({ tid: 103, site: "lock" });

    // Coverage loss retains prefix records and marks journal incomplete
    const lostRaw = raw(rFirst, rEv("lock-request", 2), rEv("lock-acquired", 3), rEv("lock-coverage-lost", 4, { status: "1" }), rEv("lock-request", 5));
    expect(decodeNativeJournal(lostRaw, allSites, false)).toMatchObject({ status: "incomplete", records: expect.any(Array) });
    expect(decodeNativeJournal(lostRaw, allSites, false).records).toHaveLength(3);
    expect(analyzeRawMutexJournal("x".repeat(2_097_153), allSites, { pid: "100", truncated: false }).reason).toContain("size limit");

    // Wait custody rejection bounds
    const edges = Array.from({ length: 12 }, (_, i) => ({ pid: 10, lockId: String(12 - i), address: String((12 - i) * 4096), modeSite: `site-${12 - i}` }));
    const unq = new Map(edges.map(({ pid, lockId, modeSite }) => [`${pid}:${lockId}`, { reason: "missing-custody-proof" as const, site: modeSite }]));
    const rejected = waitCustodyRejection([{ edges }], unq);
    expect(rejected?.mutexes).toHaveLength(8);
    expect(rejected?.omitted).toBe(4);
    expect(WaitCustodyRejectionSchema.safeParse(rejected).success).toBe(true);
  });
});

describe("Wait snapshots, linked recordings, and truncation parity", () => {
  test("Parses untimed futex syscalls and checks 64-bit word range bounds", () => {
    expect(parseFutexWait("202 0x12345000 0x80 0x2 0x0 0x0 0x0 0xaaa 0xbbb", "x64"))
      .toEqual({ address: "305418240", expected: 2, operation: "wait", private: true });
    expect(parseFutexWait("202 0x12345004 0x189 0x1 0x0 0x0 0xffffffff 0xaaa 0xbbb", "x64"))
      .toEqual({ address: "305418244", expected: 1, operation: "wait-bitset", private: true });
    for (const raw of ["running", "202 0x12345000 0x81 0x2 0x0 0x0 0x0 0xaaa 0xbbb", "202 0x12345000 0x80 0x2 0x1 0x0 0x0 0xaaa 0xbbb"]) {
      expect(parseFutexWait(raw, "x64")).toBeNull();
    }
    expect(parseFutexWait("202 0x12345000 0x80 0x2 0x0 0x0 0x0 0xaaa 0xbbb", "arm64")).toBeNull();

    const wait = { address: "9007199254741000", expected: 2, operation: "wait" as const, private: true };
    expect(matchesFutexRange(wait, "9007199254740992", "12", 2)).toBe(true);
    expect(matchesFutexRange(wait, "9007199254740992", "11", 2)).toBe(false);
    expect(matchesFutexRange(wait, "9007199254740992", "12", 1)).toBe(false);
  });

  test("Assesses open wait chains and linked v2 wait journals, failing closed on digest or recording tamper", async () => {
    const sampleSites = new Set([...sites, "lock-c", "wait-c"]);
    const sample = openWaitChain();
    const ctx = { sites: sampleSites, journal: sample.probes, journalTruncated: false, targetPid: 100, unqualifiedLocks: new Set<string>() };
    expect(await assessNativeWaitSample(sample, ctx)).toMatchObject({ kind: "sampled", assessedWaits: 2, otherThreads: 2 });
    expect((await assessNativeWaitSample(sample, { ...ctx, unqualifiedLocks: new Set(["100:3"]) })).kind).toBe("incomplete");
    expect((await assessNativeWaitSample(sample, { ...ctx, journalTruncated: true })).kind).toBe("invalid");

    const { journal, evidence: linked } = await linkedWait();
    expect(parseNativeWaitReport(JSON.stringify(linked), sites, journal)?.edges).toHaveLength(2);
    expect(analyzeNativeWait(linked, sites, "!" + journal.slice(1))).toBeNull();

    // Linked wait recording rejects substituted journal or contradictory sampling failure
    const rec = await linkedWaitRecording();
    const parsed = await readRecording(JSON.stringify(rec));
    expect(waitReportCycleCandidates(parsed.timeline!, parsed.native!.envelope, parsed.native!.envelope.reports[0]!.raw)).toHaveLength(1);
    const tampered = structuredClone(rec);
    tampered.rawChannels.native.text = tampered.rawChannels.native.text.replaceAll("12288", "12289");
    await expect(readRecording(JSON.stringify(tampered))).rejects.toThrow(/wait|journal/i);

    const report = rec.reports[0]!;
    const snapshot = { runId: rec.timeline.runId, producer: "linux-futex-snapshot" as const, producerVersion: "1" as const, raw: report.raw, sha256: await sha256(report.raw) };
    await expect(readRecording(JSON.stringify({ ...rec, reports: [], waitSnapshot: snapshot, waitSamplingFailure: "snapshot-rejected" }))).rejects.toThrow(/contradict/i);
  });

  test("Enforces truncation parity across legacy reports and canonical wait snapshots", async () => {
    for (const legacy of [true, false]) {
      const input = await deadlockRecording([1, 0, null, null]);
      const report = input.reports[0]!;
      if (!legacy) {
        input.waitSnapshot = { runId: input.timeline.runId, producer: "linux-futex-snapshot", producerVersion: "1", raw: report.raw, sha256: report.sha256 };
        input.reports = [];
      }
      const baseline = await readRecording(JSON.stringify(input));
      expect(recordedDeadlockCandidates(baseline.timeline!, baseline.native!.envelope)?.cycles).toHaveLength(1);
      if (legacy) expect(waitReportCycleCandidates(baseline.timeline!, baseline.native!.envelope, report.raw)).toHaveLength(1);
      else expect(assessRetainedNativeWaitSample(baseline.native!.envelope)?.kind).toBe("cycle");

      input.rawChannels!.native.text = input.rawChannels!.native.text.slice(0, -10);
      input.rawChannels!.native.truncated = true;
      const lost = await readRecording(JSON.stringify(input));
      if (legacy) expect(waitReportCycleCandidates(lost.timeline!, lost.native!.envelope, report.raw)).toEqual([]);
      else expect(assessRetainedNativeWaitSample(lost.native!.envelope)).toBeUndefined();
      expect(recordedDeadlockCandidates(lost.timeline!, lost.native!.envelope)).toBeNull();
      expect(recordedDeadlockQualification(lost.timeline!, lost.native!.envelope)).toBeNull();
      expect(reviewRecording(lost).checks.find(({ id }) => id === "mutex-deadlock")).toMatchObject({ status: "incomplete", findings: [] });
    }
  });
});
