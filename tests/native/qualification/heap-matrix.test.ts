// What: Tests heap matrix and positive fault modes (Heap matrix, Heap positive).
// Why: Exercises real compiled C/Rust binaries and runtime hooks for heap matrix and positive fault modes to catch ABI, compiler, or kernel regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { analyzeHeapEvidence } from "../../../src/core/heap/analyze";
import { type HeapEvent, type HeapEvidence, HeapEvidenceSchema, type HeapFindingReason } from "../../../src/core/heap/evidence";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { recordedHeapOperationCandidates } from "../../../src/core/heap/recorded/qualification";
import type { CheckId } from "../../../src/core/review/check-registry";
import { planSource } from "../../../tools/standalone/plan";
import { isWrappedHeapSite } from "../../../src/core/trace/site-id";
import { strictSource } from "../../fixtures/tools/observer/capture";
import { captureQualification } from "../../fixtures/tools/qualification/capture";

describe("Heap matrix", () => {
  const checks = ["heap-use-after-free", "double-free", "invalid-free"] as const;

  for (const [name, path, language, foreign, expected, width] of [
    ["C to Rust calloc", "tests/fixtures/native/heap/c-to-rust-calloc.c", "C", "rust", "c-rust=113\n", 4],
    ["Rust to C malloc", "tests/fixtures/native/heap/rust-to-c-malloc.rs", "Rust", "c", "rust-c=44\n", 2],
  ] as const) {
    test(`${name} native control and modeled replays`, async () => {
      const source = await readFile(path, "utf8");
      const plan = await planSource({ source, runId: randomUUID(), inspectionId: randomUUID() });
      if (!plan.ok) throw new Error(plan.message);
      await strictSource(source, language);
      // Check both compiler units at each ordinary optimization level
      await strictSource(foreign === "rust" ? `${plan.plan.units.rust}\nfn main() {}\n` : plan.plan.units.c,
        foreign === "rust" ? "Rust" : "C");
      const { recording, directory } = await captureQualification(path);
      if (!recording.timeline || !recording.native) throw new Error("Expected a native timeline");
      expect(recording.native.output.stdout).toBe(expected);
      expect(recording.native.envelope.observationProfile).toBe("observe");
      expect(recording.native.envelope.rawChannels?.tsan).toBeUndefined();
      const trace = recording.timeline;
      expect(trace.bundle.sources.find(({ id }) => id === "original")?.text).toBe(source);
      expect(trace.hasRepresentedEvidenceLoss).toBe(false);
      expect(trace.bundle.supervisor).toMatchObject({ code: "0", completeness: "complete", termination: "exited" });
      const captured = trace.orderedEvents;
      const allocations = captured.filter((event) => event.kind === "heapallocate" && !isWrappedHeapSite(event.siteId));
      const allocation = allocations[0];
      const release = captured.find((event) => event.kind === "heapfreeattempt" && !isWrappedHeapSite(event.siteId));
      const completion = captured.find((event) => event.kind === "heapfreecomplete" && !isWrappedHeapSite(event.siteId));
      const accesses = captured.filter((event) => event.kind === "heapaccess");
      if (!allocation?.heap || !("size" in allocation.heap) || !release?.heap || !("allocationId" in release.heap) ||
          !completion?.heap || !("attemptId" in completion.heap)) throw new Error("Expected captured heap evidence");
      expect(allocation.heap.allocator).toBe("c-malloc");
      expect(BigInt(allocation.heap.size)).toBeGreaterThan(1n);
      expect(release.heap.allocationId).toBe(allocation.id);
      expect(release.heap.address).toBe(allocation.heap.address);
      expect(completion.heap.attemptId).toBe(release.id);
      expect(accesses.length).toBeGreaterThan(0);
      expect(accesses.every(({ heap }) => {
        if (!heap || !("widthBytes" in heap)) return false;
        const owner = allocations.find((item) => item.id === heap.allocationId);
        return owner?.heap && "size" in owner.heap && heap.widthBytes === width && heap.address === owner.heap.address;
      })).toBe(true);
      const foreignAccesses = accesses.filter(({ siteId, heap }) => heap && "allocationId" in heap && heap.allocationId === allocation.id &&
        trace.bundle.siteMap.find((site) => site.id === siteId)?.language === foreign);
      expect(foreignAccesses.some(({ heap }) => heap && "mode" in heap && heap.mode === "read")).toBe(true);
      expect(foreignAccesses.some(({ heap }) => heap && "mode" in heap && heap.mode === "write")).toBe(true);

      // Incomplete overall coverage still requires each individual control to be evaluated
      const results = heapChecks(trace, recording.native.envelope.rawChannels);
      for (const id of checks) {
        expect(results[id]).toMatchObject({ status: "incomplete", findings: [] });
        expect(results[id]!.evaluatedOccurrences).toBeGreaterThan(0);
      }
      if (process.env["WITNESS_QUALIFICATION_DIR"]) {
        await writeFile(join(directory, "native-heap-checks.json"), JSON.stringify(results, null, 2) + "\n");
      }

      // Only captured heap payloads and source IDs enter the modeled replay
      const replay = HeapEvidenceSchema.parse({ runId: trace.bundle.runId, edges: [],
        coverage: { allocations: false, deallocations: false, accesses: false, provenance: false, ordering: false },
        events: captured.filter((event) => event.heap).map((event) => ({ id: event.id, threadId: event.threadId,
          sequence: event.sequence, segment: `captured-${event.threadId}`, siteId: event.siteId, kind: event.kind, heap: event.heap })) });
      const observedAllocation = replay.events.find((event) => event.kind === "heapallocate");
      const observedRelease = replay.events.find((event) => event.kind === "heapfreeattempt");
      const observedAccess = replay.events.find((event) => event.kind === "heapaccess");
      if (!observedAllocation || !observedRelease || !observedAccess) throw new Error("Expected replay inputs");
      const next = (replay.events.reduce((latest, event) => {
        const sequence = BigInt(event.sequence);
        return sequence > latest ? sequence : latest;
      }, 0n) + 1n).toString();

      // A post-release access and repeated free are modeled, not native operations
      const use = { ...observedAccess, id: "modeled-use-after-free", sequence: next };
      const double = { ...observedRelease, id: "modeled-double-free", sequence: next };
      const interior = { ...observedRelease, heap: { ...observedRelease.heap,
        address: (BigInt(observedAllocation.heap.address) + 1n).toString() } };
      const modeled: readonly [string, HeapEvidence, HeapFindingReason, string][] = [
        ["heap-use-after-free", { ...replay, events: [...replay.events, use] }, "released-allocation",
          "A copied access is placed after the observed release"],
        ["double-free", { ...replay, events: [...replay.events, double] }, "repeated-release",
          "A copied free attempt is placed after the observed release"],
        ["invalid-free", { ...replay, events: replay.events.filter((event) => event.id !== completion.id)
          .map((event) => event.id === observedRelease.id ? interior : event) }, "interior-pointer",
          "The release address is changed to an interior byte and its completion is removed"],
      ];
      const saveReplay = async (name: string, change: string, input: HeapEvidence) => {
        const analysis = analyzeHeapEvidence(input);
        if (process.env["WITNESS_QUALIFICATION_DIR"]) {
          await writeFile(join(directory, `modeled-${name}.json`), JSON.stringify({
            kind: "modeled-replay-not-native", basedOn: "trace.json", change, input, analysis,
          }, null, 2) + "\n");
        }
        return analysis;
      };
      for (const [rule, input, reason, change] of modeled) {
        const result = (await saveReplay(rule, change, input)).rules.find((item) => item.rule === rule);
        expect(result?.findings).toHaveLength(1);
        expect(result?.findings[0]?.reasons).toContain(reason);
      }

      // Losing generation identity must not turn an address match into a finding
      const lost = replay.events.map((event): HeapEvent => {
        if (event.kind === "heapaccess") return { ...event, heap: { ...event.heap, allocationId: null } };
        if (event.kind === "heapfreeattempt") return { ...event, heap: { ...event.heap, allocationId: null } };
        return event;
      });
      const missingIdentity = { ...replay, events: lost };
      for (const result of (await saveReplay("missing-identity", "Remove generation identity from uses and releases", missingIdentity)).rules) {
        expect(result).toMatchObject({ status: "incomplete", evaluated: 0, findings: [] });
      }

      // Missing release completion cannot prove that a later attempt follows a completed release
      const missingCompletion = { ...replay, events: [...replay.events.filter((event) => event.id !== completion.id),
        use, { ...double, sequence: (BigInt(next) + 1n).toString() }] };
      const gap = await saveReplay("missing-completion", "Remove the observed release completion before modeled later operations", missingCompletion);
      for (const rule of ["heap-use-after-free", "double-free"] as const) {
        expect(gap.rules.find((item) => item.rule === rule)).toMatchObject({ status: "incomplete", findings: [] });
      }
    }, 120_000);
  }
});

describe("Heap positive", () => {
  const fixtures = [
    {
      name: "C to Rust calloc",
      path: "tests/fixtures/native/heap/c-to-rust-calloc.c",
    },
    {
      name: "Rust to C malloc",
      path: "tests/fixtures/native/heap/rust-to-c-malloc.rs",
    },
  ] as const;
  const controls = new Map<string, ReturnType<typeof captureQualification>>();

  function controlFor(path: string): ReturnType<typeof captureQualification> {
    const existing = controls.get(path);
    if (existing) return existing;
    const capture = captureQualification(path);
    controls.set(path, capture);
    return capture;
  }

  const cases: readonly {
    readonly name: string;
    readonly mode: string;
    readonly rule: CheckId;
    readonly label: string;
    readonly reason: HeapFindingReason;
    readonly attempt: "heapaccess" | "heapfreeattempt";
    readonly findings: number;
  }[] = [
    {
      name: "use after free",
      mode: "uaf",
      rule: "heap-use-after-free",
      label: "Use after free",
      reason: "released-allocation",
      attempt: "heapaccess",
      findings: 3,
    },
    {
      name: "double free",
      mode: "double-free",
      rule: "double-free",
      label: "Double free",
      reason: "repeated-release",
      attempt: "heapfreeattempt",
      findings: 1,
    },
    {
      name: "interior free",
      mode: "invalid-free",
      rule: "invalid-free",
      label: "Invalid free",
      reason: "interior-pointer",
      attempt: "heapfreeattempt",
      findings: 1,
    },
  ];

  for (const fixture of fixtures) {
    for (const expected of cases) {
      test(`${fixture.name} ${expected.name}`, async () => {
        const source = await readFile(fixture.path, "utf8");
        const { recording, review, stderr, directory } = await captureQualification(
          fixture.path,
          { env: { WL_HEAP_FAULT: expected.mode } },
        );
        expect(stderr).toContain("TSan not run");
        expect(stderr).toContain(
          `Automatic review: ${expected.findings} WitnessLane finding(s).`,
        );
        expect(stderr).toContain(`${expected.label}: finding`);
        if (!recording.timeline || !recording.native) {
          throw new Error("Expected retained native heap evidence");
        }
        const control = await controlFor(fixture.path);
        if (!control.recording.timeline || !control.recording.native) throw new Error("Expected native control");
        expect(control.recording.runId).not.toBe(recording.runId);
        expect(control.directory).not.toBe(directory);
        const positive = recordedHeapOperationCandidates(recording.timeline, recording.native.envelope);
        const safe = recordedHeapOperationCandidates(control.recording.timeline, control.recording.native.envelope);
        const witnessed = positive?.operations.filter((operation) => operation.rule === expected.rule && operation.finding) ?? [];
        const evaluated = safe?.operations.filter((operation) => operation.rule === expected.rule && !operation.finding) ?? [];
        expect(witnessed.some((operation) => evaluated.some(({ key }) => key === operation.key))).toBe(true);
        expect(witnessed.some((operation) => operation.languages.includes("c") && operation.languages.includes("rust") &&
          evaluated.some(({ key }) => key === operation.key))).toBe(true);
        const foreign = fixture.path.endsWith(".c") ? "rust" : "c";
        const sites = new Map(recording.timeline.bundle.siteMap.map((site) => [site.id, site]));
        expect(recording.timeline.orderedEvents.some((event) => event.kind === "heapaccess" && event.siteId &&
          sites.get(event.siteId)?.language === foreign)).toBe(true);
        expect(
          recording.timeline.bundle.sources.find(({ id }) => id === "original")
            ?.text,
        ).toBe(source);
        expect(recording.native.envelope.observationProfile).toBe("observe");
        expect(recording.native.envelope.rawChannels?.tsan).toBeUndefined();
        const check = review.checks.find(({ id }) => id === expected.rule);
        expect(check?.status).toBe("finding");
        expect(check?.findings).toHaveLength(expected.findings);
        for (const item of check?.findings ?? []) {
          expect(item.detail).toMatchObject({
            kind: "allocation",
            reasons: [expected.reason],
          });
        }
        const finding = check?.findings[0];
        expect(finding?.detail).toMatchObject({
          kind: "allocation",
          reasons: [expected.reason],
        });
        if (finding?.detail?.kind !== "allocation") {
          throw new Error(`Expected allocation detail for ${expected.rule}`);
        }
        const allocationId = finding.detail.allocationEventId;
        expect(recording.timeline.orderedEvents.some((event) => event.kind === "heapaccess" && event.siteId &&
          sites.get(event.siteId)?.language === foreign && event.heap && "allocationId" in event.heap &&
          event.heap.allocationId === allocationId)).toBe(true);
        const events = new Map(
          recording.timeline.orderedEvents.map((event) => [event.id, event]),
        );
        const allocation = finding.detail.allocationEventId
          ? events.get(finding.detail.allocationEventId)
          : undefined;
        const attempt = events.get(finding.detail.attemptEventId);
        expect(allocation?.kind).toBe("heapallocate");
        expect(attempt?.kind).toBe(expected.attempt);
        const controlAllocation = control.recording.timeline.orderedEvents.find(
          (event) => event.kind === "heapallocate" && !isWrappedHeapSite(event.siteId),
        );
        const accessSites = (items: typeof recording.timeline.orderedEvents, allocationId: string | undefined) => items
          .filter((event) => event.kind === "heapaccess" && event.heap && "allocationId" in event.heap &&
            event.heap.allocationId === allocationId)
          .map((event) => event.siteId).sort();
        expect(accessSites(recording.timeline.orderedEvents, allocation?.id)).toEqual(
          accessSites(control.recording.timeline.orderedEvents, controlAllocation?.id));
        const controlRelease = control.recording.timeline.orderedEvents.find((event) => event.kind === "heapfreeattempt" &&
          event.heap && "allocationId" in event.heap && event.heap.allocationId === controlAllocation?.id);
        const firstRelease = expected.rule === "invalid-free" ? attempt :
          finding.detail.releaseEventId ? events.get(finding.detail.releaseEventId) : undefined;
        expect(firstRelease?.siteId).toBeDefined();
        expect(firstRelease?.siteId).toBe(controlRelease?.siteId);
        expect(firstRelease?.siteId && sites.get(firstRelease.siteId)?.original).toEqual(
          control.recording.timeline.bundle.siteMap.find((site) => site.id === controlRelease?.siteId)?.original);
        expect(finding.eventIds).toContain(finding.detail.attemptEventId);
        if (expected.rule === "invalid-free") {
          expect(finding.detail.releaseEventId).toBeNull();
          if (
            allocation?.kind !== "heapallocate" ||
            !allocation.heap ||
            !("address" in allocation.heap)
          ) {
            throw new Error("Expected allocation address for invalid free");
          }
          expect(BigInt(finding.detail.address)).toBe(
            BigInt(allocation.heap.address) + 1n,
          );
          return;
        }
        const release = finding.detail.releaseEventId
          ? events.get(finding.detail.releaseEventId)
          : undefined;
        const completion = recording.timeline.orderedEvents.find(
          (event) =>
            event.kind === "heapfreecomplete" &&
            event.heap &&
            "attemptId" in event.heap &&
            event.heap?.attemptId === release?.id,
        );
        expect(release?.kind).toBe("heapfreeattempt");
        expect(completion?.kind).toBe("heapfreecomplete");
        expect(BigInt(completion?.sequence ?? "0")).toBeLessThan(
          BigInt(attempt?.sequence ?? "0"),
        );
      }, 120_000);
    }
  }
});
