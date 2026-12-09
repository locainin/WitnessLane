// What: Tests C preflight, C thread handoff sites, compiler inventory, capture options/env, and capture plan creation.
// Why: Protects src/core/capture/* invariants against regressions without external services.
// Expected: Valid capture plans, preflight receipts, and inventories pass; malformed, ambiguous, or unsafe inputs fail closed.

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { CPreflightSchema, cPreflightSourceMatches } from "../../../src/core/capture/c-preflight";
import { CompilerInventorySchema, compilerSiteId, compilerSiteLabel, isCompilerSiteId, qualifiedThreadCallSites } from "../../../src/core/capture/compiler-inventory";
import { CaptureJobSchema, CapturePlanSchema, createCapturePlan } from "../../../src/core/capture/index";
import { CaptureOptionsSchema, CaptureResourcesSchema, RecordedCaptureOptionsSchema, captureOptionsKey, propertyMatchesSource } from "../../../src/core/capture/options";
import { TargetEnvSchema } from "../../../src/core/capture/target-env";
import { cPreflightQualified } from "../../../src/core/coverage/c-preflight";
import { detectorStatus } from "../../../src/core/coverage/detector";
import { nativeObservationSchema } from "../../../src/core/journal/records";
import { readRecording } from "../../../src/core/recording/index";
import { recordedSystemChecks } from "../../../src/core/review/checks";
import { canonicalize } from "../../../src/core/source/input";
import type { Inspection } from "../../../src/core/source/protocol";
import { type TraceBundle, sha256 } from "../../../src/core/trace";
import { parseSource } from "../../../src/server/parsers/index";
import { compilerInventory } from "../../../tools/capture/llvm-observer/inventory";
import { heapRecording } from "../../fixtures/core/heap";
import { abstractRecording } from "../../fixtures/core/race";
import { digest, extractEmbeddedUnits } from "../../fixtures/core/trace";

describe("C preflight and thread handoff sites", () => {
  const original = "prefix\nint c_main(void) { return 0; }\nsuffix\n";
  const start = original.indexOf("int c_main");
  const end = original.indexOf("\nsuffix");
  const unit = original.replace(/[^\n]/g, " ").slice(0, start) + original.slice(start, end) + original.replace(/[^\n]/g, " ").slice(end);

  test("Validates C preflight source binding, schema bounds, and build provenance requirements", async () => {
    const receipt = { version: 1 as const, sourceSha256: await sha256(unit), compilerSha256: "1".repeat(64),
      invocationSha256: "2".repeat(64), dependenciesSha256: "3".repeat(64), baselineSha256: "4".repeat(64),
      sourceRange: { start, end }, nakedSymbols: [], protectedFunctions: [] };
    expect(cPreflightSourceMatches(receipt, original, { text: unit, sha256: receipt.sourceSha256 })).toBe(true);
    expect(cPreflightSourceMatches(receipt, original, { text: unit.replace("return", "xxxxxx"), sha256: receipt.sourceSha256 })).toBe(false);
    expect(CPreflightSchema.safeParse({ ...receipt, nakedSymbols: ["z", "a"] }).success).toBe(false);
    expect(CPreflightSchema.safeParse({ ...receipt, filenameComparison: { version: 1, originalSha256: receipt.baselineSha256, logicalSha256: receipt.baselineSha256, adapted: { originalSha256: "c".repeat(64), logicalSha256: "d".repeat(64) } } }).success).toBe(true);
    expect(CPreflightSchema.safeParse({ ...receipt, filenameComparison: { version: 1, originalSha256: "/private/a.c", logicalSha256: "b".repeat(64) } }).success).toBe(false);

    // Build receipt provenance & missing C preflight fail closed
    const safe = await heapRecording("safe");
    const complete = await readRecording(JSON.stringify(safe));
    expect(cPreflightQualified(complete.timeline!, complete.native!.envelope)).toBe(true);
    delete safe.buildReceipt;
    const noBuild = await readRecording(JSON.stringify(safe));
    expect(cPreflightQualified(noBuild.timeline!, noBuild.native!.envelope)).toBe(false);

    const historical = await heapRecording("uaf");
    delete historical.cPreflight;
    historical.timeline.sources = historical.timeline.sources.filter(({ id }) => id !== "c-original");
    const histRec = await readRecording(JSON.stringify(historical));
    expect(recordedSystemChecks(histRec.timeline!, histRec.native!.envelope, false).checks.every((c) => c.status === "incomplete" && c.reason?.includes("C semantic preflight"))).toBe(true);
    historical.observationProfile = "observe-tsan"; historical.captureOptions = { profile: "observe-tsan" };
    historical.rawChannels!.tsan = { text: "", truncated: false };
    const tsanRec = await readRecording(JSON.stringify(historical));
    expect(detectorStatus(tsanRec.native!.envelope, tsanRec.timeline!)).toBe("incomplete");
  });

  test("Validates C thread handoff markers, wrapper sites, and provider receipts", () => {
    const create = { siteId: "c-thread-create-5", operation: "create", line: 1, column: 3 } as const;
    const join = { siteId: "c-join-9", operation: "join", line: 2, column: 1 } as const;
    expect(CompilerInventorySchema.safeParse({ sites: [], skipped: [], cThreadHandoffSites: [create, join] }).success).toBe(true);
    expect(CompilerInventorySchema.safeParse({ sites: [], skipped: [], cThreadHandoffSites: [create, create] }).success).toBe(false);
    expect(compilerInventory(`WL_C_THREAD_HANDOFF ${JSON.stringify(create)}\n`, "c").cThreadHandoffSites).toEqual([create]);
    expect(() => compilerInventory(`WL_C_THREAD_HANDOFF ${JSON.stringify(create)}\n`, "rust")).toThrow();

    const source = "  witness_thread_create(0);\n";
    const authored = "     pthread_create(0);\n";
    const timeline = { sources: [{ id: "c", text: source }, { id: "original", text: authored }], siteMap: [{
      id: create.siteId, language: "c", sourceId: "c", label: "thread-create",
      range: { start: 2, end: source.length - 2 }, original: { sourceId: "original", range: { start: 5, end: authored.length - 1 } },
    }] } as unknown as Pick<TraceBundle, "sources" | "siteMap">;
    expect(qualifiedThreadCallSites(timeline, [create])?.get(create.siteId)).toBe("create");
    expect(qualifiedThreadCallSites(timeline, [{ ...create, column: 4 }])).toBeNull();

    const row = { site: "c-join-9", pid: "1", tid: "1", seq: "1", status: "0", observationOrder: "1",
      threadToken: "1", targetTid: "2", parentTid: "0", libcThreadProvider: "glibc" };
    expect(nativeObservationSchema.safeParse({ ...row, kind: "join-end" }).success).toBe(true);
    expect(nativeObservationSchema.safeParse({ ...row, kind: "join-start" }).success).toBe(false);
    expect(nativeObservationSchema.safeParse({ ...row, status: "1", kind: "join-end" }).success).toBe(false);
  });
});

describe("Compiler inventory and profiles", () => {
  test("Validates pthread sites, Rust custody, identifiers, relations, and static storage bounds", async () => {
    const site = { id: 2000001, kind: "pthread", language: "rust", functionName: "worker", line: 4, column: 8,
      atomic: false, volatile: false, operation: "pthread_mutex_unlock", abi: "c" } as const;
    const parsed = CompilerInventorySchema.parse({ sites: [site], skipped: [] });
    expect(compilerSiteId(parsed.sites[0]!)).toBe("g-r-pthread-2000001");
    expect(compilerSiteLabel(parsed.sites[0]!)).toBe("pthread_mutex_unlock");
    expect(isCompilerSiteId("g-r-pthread-2000001")).toBe(true);
    expect(isCompilerSiteId("g-c-readaddr4-1000001")).toBe(false);

    // Closed lock site and Rust pthread custody validation
    const lock = { id: 1000001, kind: "pthread", language: "c", functionName: "w", line: 4, column: 8,
      atomic: false, volatile: false, operation: "pthread_mutex_lock", abi: "c", closedLockSite: "c-lock-request-10" };
    expect(CompilerInventorySchema.safeParse({ sites: [lock], skipped: [] }).success).toBe(true);
    expect(CompilerInventorySchema.safeParse({ sites: [{ ...lock, operation: "pthread_mutex_unlock" }], skipped: [] }).success).toBe(false);

    const rustInit = { id: 2000001, kind: "pthread", language: "rust", functionName: "w", line: 4, column: 8,
      atomic: false, volatile: false, operation: "pthread_mutex_init", abi: "c", rustPthreadCustody: 1 };
    const comps = ["pthread_mutex_lock", "pthread_mutex_unlock", "pthread_mutex_destroy"]
      .map((op, i) => ({ ...rustInit, id: 2000002 + i, line: 5 + i, operation: op }));
    const profile = { compiler: "ad3d0bc141a02cf446e384136d250a1f6950fed5", proof: "boxed-pthread-v1" };
    expect(CompilerInventorySchema.safeParse({ sites: [rustInit, ...comps], skipped: [], rustPthreadCustodyProfile: profile }).success).toBe(true);
    expect(CompilerInventorySchema.safeParse({ sites: [rustInit], skipped: [], rustPthreadCustodyProfile: profile }).success).toBe(false);

    // Static storage 64-bit bounds and duplicate ID rejection
    const st = { id: 1000001, kind: "valueread", language: "c", functionName: "f", line: 1, column: 1,
      atomic: false, volatile: false, widthBytes: 8, storage: { kind: "static-global", symbol: "s", sizeBytes: "18446744073709551615", offsetBytes: "18446744073709551607" } };
    expect(CompilerInventorySchema.safeParse({ sites: [st], skipped: [] }).success).toBe(true);
    expect(CompilerInventorySchema.safeParse({ sites: [{ ...st, storage: { ...st.storage, offsetBytes: "18446744073709551608" } }], skipped: [] }).success).toBe(false);
    expect(CompilerInventorySchema.safeParse({ sites: [st, { ...st, kind: "valuewrite" }], skipped: [] }).success).toBe(false);

    // Mixed closed thread profile rejected
    const evidence = await abstractRecording();
    const rustSrc = 'pub extern "C" fn leaf() {}\n';
    evidence.timeline.sources.push({ id: "rust", text: rustSrc, sha256: await digest(rustSrc) });
    await expect(readRecording(JSON.stringify(evidence))).rejects.toThrow("Closed C thread profile requires a single C source unit");
  });
});

describe("Capture options, target env, and capture plans", () => {
  async function inspect(submittedText: string): Promise<Inspection> {
    const canonicalText = canonicalize(submittedText);
    return { ...await parseSource(canonicalText), id: crypto.randomUUID(), provenance: "source", submittedText, canonicalText, sourceHash: await sha256(canonicalText) };
  }

  test("Validates capture schemas, options canonicalization, resources, and target env", () => {
    const opts = CaptureOptionsSchema.parse({ deadlineMs: 60_000, archiveBytes: 1024, focus: { kind: "source-lines", lines: [14, 3] } });
    expect(opts.focus).toEqual({ kind: "source-lines", lines: [3, 14] });
    expect(captureOptionsKey(opts)).toBe(captureOptionsKey(CaptureOptionsSchema.parse({ focus: { lines: [14, 3], kind: "source-lines" }, archiveBytes: 1024, deadlineMs: 60_000 })));
    expect(CaptureOptionsSchema.safeParse({ deadlineMs: 60_001 }).success).toBe(false);

    const src = { sha256: "a".repeat(64), text: "x = y;" };
    const prop = { sourceHash: src.sha256, start: 0, end: 5 };
    expect(CaptureOptionsSchema.safeParse({ property: prop }).success).toBe(false);
    expect(RecordedCaptureOptionsSchema.parse({ property: prop })).toEqual({ property: prop });
    expect(propertyMatchesSource(prop, src)).toBe(true);

    const res = { memoryAvailableBytes: 1_000, storageAvailableBytes: 2_000, archiveBudgetBytes: 100,
      archive: { bytes: 100, truncated: false, sha256: "a".repeat(64) } };
    expect(CaptureResourcesSchema.parse(res)).toEqual(res);
    expect(CaptureResourcesSchema.safeParse({ ...res, archive: { ...res.archive, bytes: 101 } }).success).toBe(false);

    const job = { id: crypto.randomUUID(), inspectionId: crypto.randomUUID(), sourceHash: "a".repeat(64), phase: "ready", outcome: { kind: "witnessed" }, error: null, recordingAvailable: true };
    expect(CaptureJobSchema.parse(job).outcome?.kind).toBe("witnessed");
    expect(CaptureJobSchema.safeParse({ ...job, recordingAvailable: false }).success).toBe(false);

    const plan = { runId: crypto.randomUUID(), inspectionId: crypto.randomUUID(), sourceHash: "a".repeat(64), submittedText: "int main(void) {}", canonicalText: "int main(void) {}", host: "c", units: { c: "int main(void) {}", rust: "" }, adapter: "source", unitRanges: { c: { start: 0, end: 17 }, rust: null } };
    expect(CapturePlanSchema.safeParse(plan).success).toBe(true);
    expect(CapturePlanSchema.safeParse({ ...plan, adapter: "source-v3" }).success).toBe(false);

    expect(TargetEnvSchema.parse([["WL_Z", "1"], ["WL_RECORDER_TOKEN", "pub"]])).toEqual([["WL_RECORDER_TOKEN", "pub"], ["WL_Z", "1"]]);
    expect(TargetEnvSchema.safeParse([["WL_OBSERVER_TRANSPORT", "priv"]]).success).toBe(false);
    expect(TargetEnvSchema.safeParse([["TSAN_OPTIONS", "x"]]).success).toBe(false);
  });

  test("Builds capture plans for embedded/single/fenced units and rejects bare CR or C splices", async () => {
    const embedded = 'int main(void) {}\n/* RUST\nfn helper() {}\nEND RUST */\n';
    expect(extractEmbeddedUnits(embedded, "c").units.rust.indexOf("fn helper")).toBe(embedded.indexOf("fn helper"));

    const sample = await readFile("tests/fixtures/samples/CinRust/lost_update/lost_update.c", "utf8");
    const plan = createCapturePlan(await inspect(sample), crypto.randomUUID());
    expect(plan).toMatchObject({ adapter: "source", host: "c", units: { c: sample } });
    expect(plan.adapter === "source" && plan.unitRanges.rust).not.toBeNull();

    // Single-language & CRLF canonicalization
    const crlf = "int main(void) { return 0; }\r\n";
    const single = createCapturePlan(await inspect(crlf), crypto.randomUUID());
    expect(single).toMatchObject({ submittedText: crlf, canonicalText: "int main(void) { return 0; }\n", host: "c" });

    // Bare CR, line splice, trigraph, and dual entry points fail closed
    for (const bad of [
      "// hidden\rint injected = 1;\nint main(void) { return 0; }\n",
      "// hidden \\\nint injected = 1;\nint main(void) { return 0; }\n",
      "// hidden ??/\nint injected = 1;\nint main(void) { return 0; }\n",
      "```c\nint main(void) {}\n```\n```rust\nfn main() {}\n```\n",
    ]) {
      const inspected = await inspect(bad);
      expect(() => createCapturePlan(inspected, crypto.randomUUID())).toThrow();
    }
  });
});
