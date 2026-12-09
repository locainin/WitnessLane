// Runs guarded recorded-race reference checks in a separate process for unit tests

import { readFileSync } from "node:fs";
import { analyzeRecordedDataRaces } from "../../../../src/core/race/recorded/analyze";
import { buildRaceOrdering } from "../../../../src/core/race/recorded/ordering";
import { recordedRaceQualification } from "../../../../src/core/race/recorded/qualification";
import { readRecording } from "../../../../src/core/recording/index";
import type { NativeRecordingBundle } from "../../../../src/core/recording/native";
import { reviewRecording, reviewSummary } from "../../../../src/core/review/recording";
import { canonicalJson, sha256 } from "../../../../src/core/trace";

const input = JSON.parse(readFileSync(0, "utf8")) as NativeRecordingBundle;
if (input.buildProofV2 && input.binarySha256 && input.captureResources?.buildEvidence && !input.launchReceipt) {
  const executable = { role: "executable" as const, sha256: input.binarySha256, required: true };
  const interpreter = { role: "interpreter" as const, sha256: "a".repeat(64), required: true };
  input.buildProofV2.expectedLaunch = {
    version: 2, runId: input.timeline.runId, planSha256: input.buildProofV2.manifest.launch,
    objects: [executable, interpreter], complete: false,
  };
  input.buildProofV2.manifest.expectedLaunch = await sha256(canonicalJson(input.buildProofV2.expectedLaunch));
  input.captureResources.buildEvidence.manifest = await sha256(canonicalJson(input.buildProofV2.manifest));
  input.prelaunchIdentity = {
    version: 1, runId: input.timeline.runId, executableSha256: input.binarySha256,
    interpreter: { kind: "dynamic", sha256: interpreter.sha256, buildId: "a".repeat(40), profileSha256: null }, complete: false,
  };
  input.launchReceipt = {
    version: 2, runId: input.timeline.runId, pid: input.timeline.process.nativeId,
    executableSha256: input.binarySha256, objects: [executable, interpreter], channelSha256: "f".repeat(64),
    vdso: { sha256: "b".repeat(64), kernel: "6.1.0-test" }, complete: false,
  };
}
const recording = await readRecording(JSON.stringify(input), "supervised");
if (!recording.native) throw new Error("Expected native recording");
const envelope = recording.native.envelope;
const analysis = analyzeRecordedDataRaces(recording.timeline, envelope);
const ordering = buildRaceOrdering(recording.timeline, envelope);
const review = reviewRecording(recording);
const qualification = recordedRaceQualification(recording.timeline, envelope);
process.stdout.write(JSON.stringify({
  analysis,
  ordering,
  storedOrdering: envelope.raceOrdering,
  checks: review.checks,
  findings: review.findings,
  summary: reviewSummary(review),
  qualification,
}));
