// Evidence authority tiers and finding admission must match the soundness policy across all trust-boundary combinations
import { z } from "zod";
import { evidenceAuthority, type AuthorityTier, type CoverageGaps, type FindingKind } from "../../../../src/core/authority";
import type { NativeRecordingBundle, ValidatedNativeTrace } from "../../../../src/core/recording/native";

export const authority = z.strictObject({
  envelope: z.enum(["bound", "mismatched", "missing"]),
  boundary: z.boolean(),
  supervised: z.boolean(),
  semantic: z.enum(["consistent", "inconsistent", "unavailable"]),
  buildBound: z.boolean(),
  launch: z.enum(["full", "prelaunch", "none"]),
  channelMode: z.enum(["complete", "truncated", "scope_drops"]),
});

export function checkAuthority({
  envelope, boundary, supervised, semantic, buildBound, launch, channelMode,
}: z.infer<typeof authority>) {
  const hash = "a".repeat(64);
  const statusLine = JSON.stringify({
    kind: "status", pid: "100", tid: "101", seq: "1",
    value: channelMode === "scope_drops" ? "1" : "0",
    extra: "0",
    ...(channelMode === "scope_drops" ? { scopeDropped: "1" } : {}),
  }) + "\n";

  const bundle = {
    runId: "run-1",
    process: { nativeId: "100" },
    sources: [{ id: "c" }, { id: "rust" }],
    threads: [{ id: "t1", nativeId: "101" }],
    supervisor: {
      termination: "exited",
      code: "0",
      completeness: channelMode === "complete" ? "complete" : "incomplete",
    },
    coverage: { memory: { droppedEvents: 0 } },
    events: [
      { id: "e1", threadId: "t1", kind: "threadstart" },
      { id: "e2", threadId: "t1", kind: "threadend" },
    ],
  };

  const evidence = {
    timeline: envelope === "mismatched" ? { ...bundle } : bundle,
    observationProfile: "observe",
    binarySha256: hash,
    processBoundaryMarker: { observed: boundary },
    compilerObserver: { version: 1 },
    compilerInventory: { processBoundaryProfilesV2: ["c", "rust"], processBoundaryProfiles: [] },
    buildReceipt: buildBound ? { version: 2, executableSha256: hash } : undefined,
    prelaunchIdentity: launch !== "none" ? { ok: true } : undefined,
    launchReceipt: launch === "full" ? { ok: true } : undefined,
    rawChannels: {
      events: { text: statusLine, truncated: channelMode === "truncated" },
      native: { text: "", truncated: false },
    },
  } as unknown as NativeRecordingBundle;

  const trace = {
    bundle,
    orderedEvents: bundle.events,
    hasRepresentedEvidenceLoss: channelMode !== "complete",
    provenance: supervised ? "supervised" : "imported",
    semanticConsistency: semantic,
    envelope: envelope === "missing" ? undefined : evidence,
  } as unknown as ValidatedNativeTrace;

  const auth = evidenceAuthority(trace, envelope === "missing" ? undefined : evidence);

  // Independent soundness policy oracle
  const hasIdentity = envelope === "bound";
  const isBound = hasIdentity && !boundary;
  const localOk = isBound && supervised && semantic !== "inconsistent" &&
    (buildBound || semantic === "consistent") && launch !== "none";
  const closedOk = localOk && launch === "full" && channelMode !== "truncated";
  const expectedTier: AuthorityTier = !isBound ? "withheld" : closedOk ? "closed" : localOk ? "local" : "diagnostic";
  const expectedProcessComplete = isBound && supervised && launch === "full" && channelMode === "complete" &&
    semantic !== "inconsistent" && (semantic === "consistent" || buildBound);

  if (auth.tier !== expectedTier) return false;
  if (auth.processComplete !== expectedProcessComplete) return false;
  if ((auth.bound !== undefined) !== isBound) return false;
  if ((auth.identityBound !== undefined) !== hasIdentity) return false;
  // Process-complete runs must always achieve the closed authority tier
  if (auth.processComplete && auth.tier !== "closed") return false;

  const localKinds: FindingKind[] = [
    "heap-use-after-free", "double-free", "invalid-free", "invalid-mutex-operation", "mutex-deadlock",
  ];
  const gapVariants: CoverageGaps[] = [{}, { moduleGap: true }, { hasOmission: true }];

  for (const gaps of gapVariants) {
    // Data race requires closed tier with neither module gap nor omission
    const expRace = !isBound ? "withheld"
      : expectedTier === "closed" && !gaps.moduleGap && !gaps.hasOmission ? "authoritative" : "process-unproved";
    if (auth.admits("data-race", gaps) !== expRace) return false;

    for (const kind of localKinds) {
      const expLocal = !isBound ? "withheld"
        : (expectedTier === "local" || expectedTier === "closed") && !gaps.hasOmission ? "authoritative" : "process-unproved";
      if (auth.admits(kind, gaps) !== expLocal) return false;
    }

    const expCheck = expectedTier === "local" || expectedTier === "closed" ? "authoritative" : "process-unproved";
    if (auth.admits("recorded-check", gaps) !== expCheck) return false;

    const expRetained = !hasIdentity ? "withheld" : expCheck;
    if (auth.admits("retained-check", gaps) !== expRetained) return false;

    const expReport = !hasIdentity ? "withheld" : expectedProcessComplete ? "authoritative" : "process-unproved";
    if (auth.admits("detector-report", gaps) !== expReport) return false;
  }

  return true;
}
