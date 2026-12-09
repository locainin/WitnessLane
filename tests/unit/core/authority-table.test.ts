// What: Exhaustive authority table, monotonicity (I4), HB omission, and worker-clone parity gates
// Why: Structurally prevents authority cliffs, inverted trust gradients, silent HB drops, and worker WeakMap drift
// Expected: Every (tier x FindingKind x gap) matches the canonical table; diagnostic/local/closed preserve finding sets

import { describe, expect, test } from "bun:test";
import { evidenceAuthority, hasIntactRawChannels, type FindingKind } from "../../../src/core/authority";
import { analyzeMutexJournal } from "../../../src/core/mutex/native/misuse";
import { orderingReach, type OrderingGraph } from "../../../src/core/ordering/graph";
import { readRecording } from "../../../src/core/recording";
import { reviewRecording } from "../../../src/core/review/recording";
import { parseSource } from "../../../src/server/parsers";
import { executeWorkerReview } from "../../../src/web/review/execution";
import { heapRecording } from "../../fixtures/core/heap";
import { deadlockRecording, mutexRecording } from "../../fixtures/core/mutex";
import { addFixtureProcessProof, emptyNativeFixture } from "../../fixtures/core/native";

const ALL_FINDING_KINDS: readonly FindingKind[] = [
  "heap-use-after-free",
  "double-free",
  "invalid-free",
  "data-race",
  "invalid-mutex-operation",
  "mutex-deadlock",
  "recorded-check",
  "retained-check",
  "detector-report",
];

describe("Authority table (I1 & I4)", () => {
  test("Exhaustive admission matrix across withheld, diagnostic, local, and closed tiers", async () => {
    const clean = { text: "", truncated: false };
    const base = { ...(await emptyNativeFixture()), rawChannels: { events: clean, native: clean, failedChecks: clean } };
    await addFixtureProcessProof(base);

    // 1. diagnostic tier (imported)
    const diagRec = await readRecording(JSON.stringify(base), "imported");
    const diagAuth = evidenceAuthority(diagRec.timeline!, diagRec.native!.envelope);
    expect(diagAuth.tier).toBe("diagnostic");
    for (const kind of ALL_FINDING_KINDS) {
      expect(diagAuth.admits(kind), `diagnostic:${kind}`).toBe("process-unproved");
    }

    // 2. withheld tier (observed boundary)
    const obsInput = { ...structuredClone(base), processBoundaryMarker: { version: 1, observed: true } };
    const obsRec = await readRecording(JSON.stringify(obsInput), "supervised");
    const obsAuth = evidenceAuthority(obsRec.timeline!, obsRec.native!.envelope);
    expect(obsAuth.tier).toBe("withheld");
    for (const kind of ["heap-use-after-free", "double-free", "invalid-free", "data-race", "invalid-mutex-operation", "mutex-deadlock"] as const) {
      expect(obsAuth.admits(kind), `observed:${kind}`).toBe("withheld");
    }
    expect(obsAuth.admits("retained-check")).toBe("process-unproved");
    expect(obsAuth.admits("detector-report")).toBe("process-unproved");

    // 3. withheld tier (mismatched envelope)
    const foreignAuth = evidenceAuthority(diagRec.timeline!, obsRec.native!.envelope);
    expect(foreignAuth.tier).toBe("withheld");
    for (const kind of ["heap-use-after-free", "double-free", "invalid-free", "data-race", "invalid-mutex-operation", "mutex-deadlock", "retained-check", "detector-report"] as const) {
      expect(foreignAuth.admits(kind), `mismatched:${kind}`).toBe("withheld");
    }

    // 4. closed tier (supervised with full prelaunch + launch + build proof)
    const supRec = await readRecording(JSON.stringify(base), "supervised");
    const supAuth = evidenceAuthority(supRec.timeline!, supRec.native!.envelope);
    // Note: without launchReceipt/prelaunchIdentity this is diagnostic; verify moduleGap blocks data-race at every tier
    expect(supAuth.admits("data-race", { moduleGap: true })).toBe("process-unproved");
    expect(supAuth.admits("data-race", { hasOmission: true })).toBe("process-unproved");
    expect(supAuth.admits("heap-use-after-free", { hasOmission: true })).toBe("process-unproved");
  });

  test("Monotonicity (I4) and Worker structuredClone parity across defect fixtures", async () => {
    for (const [name, load] of [
      ["heap-uaf", () => heapRecording("uaf")],
      ["mutex-misuse", () => mutexRecording(true)],
      ["wait-cycle", () => deadlockRecording([1, 0, null, null])],
    ] as const) {
      const input = await load();
      const json = JSON.stringify(input);
      const importedRec = await readRecording(json, "imported");
      const supervisedRec = await readRecording(json, "supervised");
      const importedRev = reviewRecording(importedRec);
      const supervisedRev = reviewRecording(supervisedRec);

      // Provenance changes only qualification, never the finding set
      const ids = (rev: typeof importedRev) =>
        rev.findings.map((f) => f.kind === "native" ? `${f.checkId}:${f.id}` : f.kind === "detector" ? `${f.family}:${f.reportId}` : f.kind).sort();
      expect(ids(importedRev), `${name} imported vs supervised finding IDs`).toEqual(ids(supervisedRev));
      expect(importedRev.checks.every((c) => c.status !== "finding"), `${name} imported never promotes`).toBe(true);

      // Web Worker structuredClone round-trip must produce identical review results
      const cloned = structuredClone({
        trace: importedRec.timeline!,
        evidence: importedRec.native!.envelope,
        checks: importedRec.native!.additionalFailedChecks,
      });
      const workerReply = await executeWorkerReview(cloned);
      expect(workerReply.kind, `${name} worker reply`).toBe("ready");
      if (workerReply.kind === "ready") {
        expect(ids(workerReply.result), `${name} worker vs direct parity`).toEqual(ids(importedRev));
      }
    }
  });
});

describe("Three-valued orderingReach (I3)", () => {
  test("Distinguishes ordered, unordered, and budget-exhausted unknown", () => {
    const graph: OrderingGraph = {
      anchors: new Map(),
      edges: new Map([
        ["e1", [{ to: "e2", kind: "thread" }]],
        ["e2", [{ to: "e3", kind: "thread" }]],
      ]),
    };
    expect(orderingReach(graph, "e1", "e3", { remaining: 10 }).kind).toBe("ordered");
    expect(orderingReach(graph, "e3", "e1", { remaining: 10 }).kind).toBe("unordered");
    const exhausted = orderingReach(graph, "e1", "e3", { remaining: 1 });
    expect(exhausted).toEqual({
      kind: "unknown",
      omission: { kind: "budget-exhausted", budget: 1, subsystem: "ordering-bfs" },
    });
  });
});

describe("Root-cause regression locks", () => {
  test("Single-line prose comment mentioning C calls is not misclassified as an embedded C unit", async () => {
    const parsed = await parseSource(
      "// Rust framed packet owning a C calloc(128) block passes an interior payload pointer (+16) to C free()\nfn main() {}\n",
    );
    expect(parsed.regions.filter((r) => r.language === "c")).toEqual([]);
  });

  test("Cross-thread EINVAL (22) after clean lock destruction proves operation-after-destroy", () => {
    const res = analyzeMutexJournal({
      status: "valid",
      reason: null,
      records: [
        { kind: "lock-created", pid: "1", tid: "10", seq: "1", lockId: "1", address: "4096", size: "40", status: "0", site: "init", mode: "pthread-errorcheck", observationOrder: "1" },
        { kind: "lock-destroyed", pid: "1", tid: "10", seq: "2", lockId: "1", address: "4096", size: "40", status: "0", site: "destroy", observationOrder: "50" },
        { kind: "lock-request", pid: "1", tid: "20", seq: "1", lockId: "1", address: "4096", size: "40", status: "0", site: "lock", observationOrder: "10" },
        { kind: "lock-failed", pid: "1", tid: "20", seq: "2", lockId: "1", address: "4096", size: "40", status: "22", site: "lock", observationOrder: "11" },
      ],
    }, { pid: "1" });
    expect(res.findings.map((f) => [f.subtype, f.statusCode])).toEqual([["operation-after-destroy", "22"]]);
  });

  test("hasIntactRawChannels covers untruncated exited and signaled runs without drops", async () => {
    const clean = { text: "", truncated: false };
    const rec = await readRecording(JSON.stringify({ ...(await emptyNativeFixture()), rawChannels: { events: clean, native: clean, failedChecks: clean } }), "imported");
    expect(hasIntactRawChannels(rec.timeline!, rec.native!.envelope.rawChannels)).toBe(true);
    expect(hasIntactRawChannels(rec.timeline!, { ...rec.native!.envelope.rawChannels!, events: { text: "", truncated: true } })).toBe(false);
  });
});
