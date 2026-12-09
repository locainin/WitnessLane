// Shared verification helpers for direct pthread CLI and guest qualification tests

import { expect } from "bun:test";
import { nativeObservationSchema, type NativeObservation } from "../../../../src/core/journal/records";
import { readRecording } from "../../../../src/core/recording/index";
import { assessRetainedNativeWaitSample } from "../../../../src/core/recording/native";
import { reviewRecording } from "../../../../src/core/review/recording";

export const directPthreadOriginal = "tests/fixtures/native/mutex/pthread-nonowner-original.rs";
export const directPthreadOriginalHash = "408c4515ccb557c5d6f1f91259bc7a6589a04c9235956660c3172434868d7f24";

export function lockRows(rows: readonly NativeObservation[], lockId: string) {
  return rows.filter((row): row is Extract<NativeObservation, { lockId: string }> =>
    "lockId" in row && row.lockId === lockId);
}

export async function verifyRejectedWait(
  recordingText: string,
  blocked: boolean,
  completedOutput: string,
  rejectAt: string,
  supervised = true,
): Promise<void> {
  const recording = await readRecording(recordingText, supervised ? "supervised" : "imported");
  const review = reviewRecording(recording);
  const misuse = review.checks.find((check) => check.id === "invalid-mutex-operation");
  const finding = supervised ? misuse?.findings[0]
    : review.findings.find((item) => item.kind === "native" && item.checkId === "invalid-mutex-operation");
  if (supervised) {
    expect(misuse?.findings).toHaveLength(1);
  } else {
    expect(misuse?.status).toBe("incomplete");
    expect(misuse?.findings).toHaveLength(0);
    expect(finding).toMatchObject({ qualification: "process-unproved" });
  }
  const detail = finding && "detail" in finding ? finding.detail : undefined;
  if (!detail || detail.kind !== "mutex") throw new Error("Expected rejected unlock evidence");
  expect(detail).toMatchObject({ mode: "pthread-errorcheck", statusCode: "1" });
  const source = recording.timeline?.bundle.sources.find((item) => item.id === "original")?.text;
  const site = recording.timeline?.bundle.siteMap.find((item) => item.id === detail.operationSite);
  expect(source?.split("\n")[(site?.original?.range.startLine ?? 0) - 1]).toContain(rejectAt);
  const cycle = review.checks.find((check) => check.id === "mutex-deadlock");
  if (!blocked || !supervised) expect(cycle?.findings).toHaveLength(0);
  const report = recording.native?.envelope.reports.find((item) => item.kind === "active-wait-cycle");
  expect(report).toBeUndefined();
  const raw = recording.native?.envelope.rawChannels?.native;
  expect(raw?.truncated).toBe(false);
  const journal = raw?.text.trim().split("\n").filter(Boolean)
    .map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown)) ?? [];
  const rows = lockRows(journal, detail.instance);
  const owner = rows.find((row) => row.kind === "lock-acquired" && row.status === "0");
  const rejected = rows.find((row) => row.kind === "lock-release-failed" && row.status === "1");
  expect(owner?.tid).toBeDefined();
  expect(owner?.tid).not.toBe(rejected?.tid);
  expect(rejected).toMatchObject({ tid: detail.tid, site: detail.operationSite, status: "1" });
  expect(rows.some((row) => row.kind === "lock-released" && row.tid === owner?.tid && row.status === "0")).toBe(true);
  if (blocked) {
    expect(["timeout", "signaled"]).toContain(recording.timeline?.bundle.supervisor.termination ?? "");
    expect(recording.native?.envelope.waitSnapshot).toBeDefined();
    if (supervised) {
      expect(["finding", "incomplete"]).toContain(cycle?.status ?? "");
    } else {
      expect(cycle?.status).toBe("incomplete");
    }
    expect(assessRetainedNativeWaitSample(recording.native!.envelope)).not.toBeNull();
  } else {
    expect(recording.native?.output.stdout).toBe(completedOutput);
    expect(recording.timeline?.bundle.supervisor).toMatchObject({ termination: "exited", code: "0", completeness: "complete" });
    const failure = recording.native?.envelope.waitSamplingFailure;
    if (failure === "no-mutex-records") {
      // A short guest run can finish before the monitor polls its final journal
      expect(cycle?.status).toBe("incomplete");
      expect(cycle?.reason).toContain("Mutex records were retained, but no stopped-state mutex snapshot was verified.");
    } else {
      expect([undefined, "no-candidate-cycle"]).toContain(failure);
      expect(cycle?.status).toBe("incomplete");
      expect(cycle?.reason).toContain(failure === "no-candidate-cycle"
        ? "The sampled mutex history did not contain a candidate wait cycle." : "No qualified stopped-state mutex snapshot was retained.");
    }
  }
}
