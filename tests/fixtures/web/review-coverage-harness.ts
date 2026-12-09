// Exercises the real review renderers in a browser without rebuilding the app

import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import type { RetainedFailedCheck } from "../../../src/core/evidence/failed-checks";
import type { ReviewAnalysis } from "../../../src/core/review/assessments";
import type { BuiltinCheckResult } from "../../../src/core/review/check-registry";
import type { ValidatedTrace } from "../../../src/core/trace";
import { traceIndex } from "../../../src/core/trace/indexing";
import { AutomaticReview } from "../../../src/web/review/automatic-review";
import { renderCheckRows } from "../../../src/web/review/check-overview";
import { recordingCoverage } from "../../../src/web/review/recording-coverage";
import { reviewAssessmentView } from "../../../src/web/review/assessment-view";
import { readRecording } from "../../../src/core/recording/index";

declare global {
  interface Window {
    reviewCoverageHarness: {
      checks: (trace: ValidatedTrace, checks: readonly BuiltinCheckResult[]) => void;
      coverage: (trace: ValidatedTrace, evidence: NativeRecordingBundle, retained?: readonly RetainedFailedCheck[]) => void;
      assessments: (analyses: readonly ReviewAnalysis[]) => void;
      review: (trace: ValidatedTrace, evidence: NativeRecordingBundle, provenance: "imported" | "captured") => void;
      coverageRecording: (input: string) => Promise<void>;
      reviewRecording: (input: string) => Promise<void>;
    };
  }
}

window.reviewCoverageHarness = {
  checks(trace, checks) {
    const host = document.createElement("main");
    document.body.replaceChildren(host);
    renderCheckRows(host, checks, (id) => { host.dataset["selectedSite"] = id; }, traceIndex(trace));
  },
  coverage(trace, evidence, retained) {
    document.body.replaceChildren(recordingCoverage(trace, evidence, retained));
  },
  async coverageRecording(input) {
    const recording = await readRecording(input);
    if (!recording.timeline || !recording.native) throw new Error("Expected native evidence");
    document.body.replaceChildren(recordingCoverage(recording.timeline, recording.native.envelope,
      recording.native.additionalFailedChecks));
  },
  assessments(analyses) {
    document.body.replaceChildren(reviewAssessmentView(analyses));
  },
  review(trace, evidence, provenance) {
    const review = new AutomaticReview();
    document.body.replaceChildren(review.host);
    Reflect.apply(review.open, review, [{ trace, evidence, checks: [] }, () => {}, undefined, provenance]);
  },
  async reviewRecording(input) {
    const recording = await readRecording(input);
    if (!recording.timeline || !recording.native) throw new Error("Expected native evidence");
    const review = new AutomaticReview();
    document.body.replaceChildren(review.host);
    review.open({ trace: recording.timeline, evidence: recording.native.envelope,
      checks: recording.native.additionalFailedChecks }, () => {}, recording.companion, "imported");
  },
};
