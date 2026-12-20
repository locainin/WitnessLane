// What: Tests server sessions, raw archives, and capture outcomes (Session handling, Raw archive, Capture outcome).
// Why: Protects the src/core/recording/index, src/core/review/check-registry, src/core/review/recording invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { readRecording } from "../../../src/core/recording/index";
import { checkOutcome, finding, systemChecks } from "../../../src/core/review/check-registry";
import { type TimelineReview, reviewRecording } from "../../../src/core/review/recording";
import { recordingOutcome, timelineOutcome } from "../../../src/server/capture-outcome";
import { RawArchive, maxRawPageBytes } from "../../../src/server/raw-archive";
import { allowedRequest } from "../../../src/server/session";
import { GuestFrames } from "../../../src/server/worker/capture/protocol";
import { emptyNativeFixture, raceNativeFixture } from "../../fixtures/core/native";

describe("Session handling", () => {
  test("Checks all method origins", () => {
    const origin = "http://127.0.0.1:7331";
    for (const method of ["GET", "HEAD", "POST"]) {
      const request = (headers: HeadersInit) => new Request(`${origin}/api/health`, { method, headers });
      expect(allowedRequest(request({ Origin: origin }), 7331)).toBe(true);
      expect(allowedRequest(request({}), 7331)).toBe(true);
      expect(allowedRequest(request({ Origin: "https://foreign.example" }), 7331)).toBe(false);
    }
  });
});

describe("Raw archive", () => {
  test("Keeps private bounded archive and enforces page/close limits", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-archive-test-"));
    try {
      const archive = new RawArchive(root, 8);
      expect(readdirSync(root)).toEqual([]);
      archive.append(Buffer.from("ab🙂"));
      archive.append(Buffer.from("cd"));
      await archive.flush();
      archive.finish(false);
      const summary = archive.info();
      expect(summary).toEqual({ size: 8, truncated: false,
        sha256: createHash("sha256").update(Buffer.from("ab🙂cd")).digest("hex") });
      expect(await archive.page(1, 5)).toEqual({ ...summary, offset: 1, nextOffset: 6,
        data: Buffer.from("b🙂").toString("base64") });
      expect((await archive.page(8, 1)).data).toBe("");
      for (const invalid of [-1, 1.5, 9, NaN]) await expect(archive.page(invalid, 1)).rejects.toThrow();
      await expect(archive.page(0, maxRawPageBytes + 1)).rejects.toThrow();
      expect(() => archive.append(Buffer.from("x"))).toThrow();
      archive.close();
      await expect(archive.page(0, 1)).rejects.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Records truncation, respects disk reserve, and bounds concurrent reads", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-archive-test-"));
    try {
      const reserved = new RawArchive(root, 8, (1n << 64n) - 1n);
      reserved.append(Buffer.from("abcdef"));
      await reserved.flush();
      reserved.finish(false);
      expect(reserved.info()).toEqual({ size: 0, truncated: true, sha256: createHash("sha256").digest("hex") });
      reserved.close();

      const archive = new RawArchive(root, 8);
      archive.append(Buffer.from("contents"));
      await archive.flush();
      expect(() => archive.append(Buffer.from("x"))).toThrow();
      archive.finish(true);
      expect(archive.info()).toMatchObject({ size: 8, truncated: true });
      const pages = await Promise.allSettled(Array.from({ length: 9 }, () => archive.page(0, 8)));
      expect(pages.filter((page) => page.status === "fulfilled")).toHaveLength(4);
      expect(pages.filter((page) => page.status === "rejected")).toHaveLength(5);
      const inflight = archive.page(0, 4);
      archive.close();
      expect(Buffer.from((await inflight).data, "base64").toString()).toBe("cont");
      await expect(archive.page(0, 1)).rejects.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Preserves compressed guest raw batches", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-archive-test-"));
    try {
      const count = 8, chunk = Buffer.alloc(4096, 65), data = gzipSync(chunk).toString("base64");
      const runId = "68c0746d-4d48-48f5-b495-16658a07ae98";
      const frame = (value: object) => `WITNESS/1 ${JSON.stringify({ runId, ...value })}\n`;
      const archive = new RawArchive(root, count * chunk.length);
      const parser = new GuestFrames(runId, () => {}, { limit: archive.limit,
        append: (bytes) => archive.append(bytes), finish: (truncated) => archive.finish(truncated) });
      const body = frame({ type: "phase", phase: "recording" }) +
        Array.from({ length: count }, (_, index) => frame({ type: "raw", offset: index * chunk.length, encoding: "gzip", data })).join("") +
        frame({ type: "raw-end", bytes: count * chunk.length, truncated: false }) +
        frame({ type: "result", result: { recording: JSON.stringify({ schemaVersion: 3, timeline: { runId } }), outcome: { kind: "incomplete" }, error: null } });
      parser.push(Buffer.from(body));
      await archive.flush();
      expect(parser.finish().recording).not.toBeNull();
      expect(archive.info()).toMatchObject({
        size: count * chunk.length,
        sha256: createHash("sha256").update(Buffer.alloc(count * chunk.length, 65)).digest("hex"),
      });
      archive.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Capture outcome", () => {
  async function assessedModel() {
    const bundle = await emptyNativeFixture();
    const check = bundle.timeline.events.find((event) => event.kind === "check")!;
    Object.assign(check, { value: "2", expected: "2", passed: true });
    bundle.timeline.supervisor.code = "0";
    const recording = await readRecording(JSON.stringify(bundle));
    if (!recording.timeline) throw new Error("Expected timeline");
    const original = reviewRecording(recording);
    if (original.kind !== "timeline") throw new Error("Expected timeline review");
    const applicationChecks = { authority: "assessed" as const, observations: 1, passed: 1, failed: 0,
      unknown: 0, retainedFailures: 0, unobservedSites: 0, emittedSites: 1, unsupportedSites: 0,
      coverage: "no-reported-loss" as const, state: "evaluated" as const };
    const review: TimelineReview = { ...original, coverage: { ...original.coverage, applicationChecks } };
    return { trace: recording.timeline, review, check };
  }

  test("Unproved reports, failed checks, and cutoffs stay diagnostic or preserve cutoff", async () => {
    const { bundle, report } = await raceNativeFixture();
    const recording = await readRecording(JSON.stringify(bundle), "supervised");
    expect(reviewRecording(recording).findings).toContainEqual(expect.objectContaining({
      kind: "detector", reportId: report.id, engine: "external-detector", qualification: "process-unproved" }));
    for (const kind of ["incomplete", "deadline", "canceled", "signaled"] as const) {
      expect(recordingOutcome(recording, { kind })).toEqual({ kind });
    }
  });

  test("Truncation, sequence gaps, and detector loss withhold success", async () => {
    const clean = { text: "", truncated: false };
    const damaged = { text: "", truncated: true };
    const base = await emptyNativeFixture();
    Object.assign(base.timeline.events.find((event) => event.kind === "check")!, { value: "2", expected: "2", passed: true });
    base.timeline.supervisor.code = "0";

    const truncated = await readRecording(JSON.stringify({ ...base, rawChannels: { events: damaged, native: clean } }));
    expect(recordingOutcome(truncated, { kind: "incomplete" })).toEqual({ kind: "incomplete" });

    const tsanLost = await readRecording(JSON.stringify({ ...base, observationProfile: "observe-tsan",
      rawChannels: { events: clean, native: clean, tsan: damaged } }));
    expect(recordingOutcome(tsanLost, { kind: "incomplete" })).toEqual({ kind: "incomplete" });
    const tsanReview = reviewRecording(tsanLost);
    expect(tsanReview.kind === "timeline" && tsanReview.coverage.dataRaces.channel).toBe("incomplete");

    const gapped = structuredClone(base);
    gapped.timeline.coverage.sequenceOrigin = 1;
    const thread = gapped.timeline.events[0]!.threadId;
    for (const event of gapped.timeline.events) {
      if (event.threadId === thread) event.sequence = String(BigInt(event.sequence) + 1n);
    }
    expect(recordingOutcome(await readRecording(JSON.stringify(gapped)), { kind: "incomplete" })).toEqual({ kind: "incomplete" });
  });

  test("Classifies assessed findings and checks and rejects contradictory review models", async () => {
    const { trace, review, check } = await assessedModel();
    expect(timelineOutcome(trace, review, false)).toEqual({ kind: "passed" });
    expect(timelineOutcome(trace, review, true)).toEqual({ kind: "incomplete" });

    const native = finding("heap-use-after-free", "uaf", "Use after free", []);
    expect(timelineOutcome(trace, { ...review, findings: [native],
      checks: systemChecks({ "heap-use-after-free": checkOutcome([native], 1, null) }) }, false)).toEqual({ kind: "witnessed" });
    // An unproved native finding must withhold a passing verdict even when recorded checks passed
    expect(timelineOutcome(trace, { ...review, findings: [{ ...native, qualification: "process-unproved" }] }, false))
      .toEqual({ kind: "incomplete" });

    const failure = { kind: "check" as const, origin: "recorded-check" as const, engine: "witnesslane" as const, eventId: check.id };
    const checks = review.coverage.applicationChecks;
    const failed: TimelineReview = { ...review, findings: [failure], coverage: { ...review.coverage,
      applicationChecks: { ...checks, passed: 0, failed: 1, coverage: "incomplete", state: "incomplete" } } };
    expect(timelineOutcome(trace, failed, false)).toEqual({ kind: "failed-check" });

    for (const bad of [
      { ...review, runId: "other-run" },
      { ...review, timelineId: "other-map" },
      { ...review, findings: [failure] },
      { ...review, coverage: { ...review.coverage, applicationChecks: { ...checks, passed: 2 } } },
      { ...review, coverage: { ...review.coverage, applicationChecks: { ...checks, unknown: -1 } } },
      { ...review, coverage: { ...review.coverage, applicationChecks: { ...checks, observations: 0, passed: 0, state: "not-assessed" as const } } },
    ]) {
      expect(timelineOutcome(trace, bad, false)).toEqual({ kind: "incomplete" });
    }
  });
});
