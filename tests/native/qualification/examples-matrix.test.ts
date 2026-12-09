// What: Multi-family qualification matrix covering provenance parity, worker structuredClone parity, and HMAC provenance verification
// Why: Structurally guards against inverted trust gradients, worker WeakMap drift, authority regressions, and provenance forgery
// Expected: Every defect family yields identical finding sets across {supervised, imported} x {direct, worker}, zero imported promotion, and HMAC rejects tampered traces

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRecording } from "../../../src/core/recording";
import { reviewRecording } from "../../../src/core/review/recording";
import { recordedTargets, sameFinding } from "../../../src/web/finding/position";
import { executeWorkerReview } from "../../../src/web/review/execution";
import { captureQualification } from "../../fixtures/tools/qualification/capture";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const REPRESENTATIVE_CASES = [
  { file: "examples/data-race/cross_language_write.c", expected: "data-race", deadline: 3 },
  { file: "examples/deadlock/c_fnptr_deadlock.c", expected: "mutex-deadlock", deadline: 2 },
  { file: "examples/mutex-misuse/cross_thread_post_destroy.c", expected: "invalid-mutex-operation", deadline: 3 },
  { file: "examples/use-after-free/callback_fnptr_uaf.c", expected: "heap-use-after-free", deadline: 3 },
  { file: "examples/double-free/aliased_double_free_c_ffi.c", expected: "double-free", deadline: 3 },
  { file: "examples/invalid-free/interior_pointer_c_ffi.c", expected: "invalid-free", deadline: 3 },
  { file: "examples/false-positives/disjoint_bytes_race_control.c", expected: null, deadline: 3 },
] as const;

describe("Multi-family provenance & worker parity matrix", () => {
  for (const item of REPRESENTATIVE_CASES) {
    test(`${item.file}: {supervised, imported} x {direct, worker} parity`, async () => {
      const { recording } = await captureQualification(item.file, { deadline: item.deadline });
      const supervised = recording;
      expect(supervised.timeline).not.toBeNull();
      expect(supervised.native).not.toBeNull();
      const imported = await readRecording(JSON.stringify(supervised.native!.envelope), "imported");
      expect(imported.timeline).not.toBeNull();
      expect(imported.native).not.toBeNull();

      const supDirect = reviewRecording(supervised);
      const impDirect = reviewRecording(imported);

      // Simulate exact Web Worker boundary: structuredClone strips all WeakMap caches
      const supReply = await executeWorkerReview(structuredClone({
        trace: supervised.timeline!,
        evidence: supervised.native!.envelope,
        checks: supervised.native!.additionalFailedChecks,
      }));
      const impReply = await executeWorkerReview(structuredClone({
        trace: imported.timeline!,
        evidence: imported.native!.envelope,
        checks: imported.native!.additionalFailedChecks,
      }));
      expect(supReply.kind).toBe("ready");
      expect(impReply.kind).toBe("ready");
      if (supReply.kind !== "ready" || impReply.kind !== "ready") return;
      const supWorker = supReply.result;
      const impWorker = impReply.result;

      const foundOf = (review: ReturnType<typeof reviewRecording>) =>
        review.checks.filter((check) => check.findings.length > 0).map((check) => check.id);
      const findingIdsOf = (review: ReturnType<typeof reviewRecording>) =>
        review.findings
          .filter((f): f is Extract<typeof f, { kind: "native" }> => f.kind === "native")
          .map((f) => `${f.checkId}:${f.id}`)
          .sort();

      const expected = item.expected === null ? [] : [item.expected];
      expect(foundOf(supDirect)).toEqual(expected);
      expect(foundOf(supWorker)).toEqual(expected);
      // Imported recordings MUST NEVER promote any finding to authoritative (check.status !== "finding")
      expect(impDirect.checks.every((c) => c.status !== "finding")).toBe(true);
      expect(impWorker.checks.every((c) => c.status !== "finding")).toBe(true);
      expect(impDirect.findings.every((f) => f.qualification === "process-unproved")).toBe(true);
      expect(impWorker.findings.every((f) => f.qualification === "process-unproved")).toBe(true);

      // Monotonicity (I4) + Direct vs Worker parity: same finding set regardless of provenance or worker serialization
      expect(findingIdsOf(supWorker)).toEqual(findingIdsOf(supDirect));
      expect(findingIdsOf(impDirect)).toEqual(findingIdsOf(supDirect));
      expect(findingIdsOf(impWorker)).toEqual(findingIdsOf(impDirect));

      // Jump-to-first-finding target parity
      const supTargets = recordedTargets(supervised.timeline!, supDirect.findings);
      const supWorkerTargets = recordedTargets(supervised.timeline!, supWorker.findings);
      const impTargets = recordedTargets(imported.timeline!, impDirect.findings);
      expect(supWorkerTargets).toEqual(supTargets);
      if (item.expected !== null) {
        expect(supTargets.length).toBeGreaterThan(0);
        expect(impTargets.length).toBeGreaterThan(0);
        expect(sameFinding(impTargets[0]!, supTargets[0]!)).toBe(true);
        expect(impTargets[0]!.qualification).toBe("process-unproved");
        expect(supTargets[0]!.qualification).toBeUndefined();
      } else {
        expect(supTargets.length).toBe(0);
      }
    }, 120_000);
  }
});

describe("HMAC provenance enforcement via wl view", () => {
  test("Verified MAC grants supervised provenance; tampered or unsigned copy is downgraded to imported", () => {
    const wlBin = join(repoRoot, "target", "release", "wl");
    expect(existsSync(wlBin)).toBe(true);
    const scratch = mkdtempSync(join(tmpdir(), "wl-provenance-gate-"));
    try {
      const env = {
        ...process.env,
        XDG_STATE_HOME: join(scratch, "state"),
        XDG_CACHE_HOME: join(scratch, "cache"),
        DISPLAY: "",
        WAYLAND_DISPLAY: "",
      };
      const capture = spawnSync(
        wlBin,
        ["--no-open", "--deadline", "3", join(repoRoot, "examples/data-race/cross_language_write.c")],
        { cwd: repoRoot, env, encoding: "utf8" },
      );
      expect(capture.status).toBe(0);

      // Find the saved trace.json under XDG_STATE_HOME/witnesslane/runs
      const runsDir = join(scratch, "state", "witnesslane", "runs");
      const files = spawnSync("find", [runsDir, "-maxdepth", "2", "-name", "trace.json"], { encoding: "utf8" })
        .stdout.trim()
        .split("\n")
        .filter(Boolean);
      expect(files.length).toBeGreaterThan(0);
      const tracePath = files[0]!;
      const macPath = `${tracePath}.provenance.mac`;
      expect(existsSync(macPath)).toBe(true);

      // 1. Opening original signed recording via `wl view <path>` must verify MAC and emit supervised + sha256
      const verifiedView = spawnSync(wlBin, ["view", tracePath], { cwd: repoRoot, env, encoding: "utf8" });
      expect(verifiedView.status).toBe(0);
      const verifiedHtml = readFileSync(verifiedView.stdout.trim(), "utf8");
      expect(verifiedHtml).toContain('data-provenance="supervised"');
      expect(verifiedHtml).toMatch(/data-provenance-sha256="[0-9a-f]{64}"/);

      // 2. Tampering 1 byte of a copy with the copied MAC must downgrade to imported (no data-provenance="supervised")
      const tamperedPath = join(scratch, "tampered.json");
      const originalBytes = readFileSync(tracePath, "utf8");
      writeFileSync(tamperedPath, `${originalBytes} `, "utf8");
      copyFileSync(macPath, `${tamperedPath}.provenance.mac`);
      const tamperedView = spawnSync(wlBin, ["view", tamperedPath], { cwd: repoRoot, env, encoding: "utf8" });
      expect(tamperedView.status).toBe(0);
      const tamperedHtml = readFileSync(tamperedView.stdout.trim(), "utf8");
      expect(tamperedHtml).not.toContain('data-provenance="supervised"');

      // 3. Unsigned copy without sidecar MAC must also be imported
      const unsignedPath = join(scratch, "unsigned.json");
      writeFileSync(unsignedPath, originalBytes, "utf8");
      const unsignedView = spawnSync(wlBin, ["view", unsignedPath], { cwd: repoRoot, env, encoding: "utf8" });
      expect(unsignedView.status).toBe(0);
      const unsignedHtml = readFileSync(unsignedView.stdout.trim(), "utf8");
      expect(unsignedHtml).not.toContain('data-provenance="supervised"');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 120_000);
});
