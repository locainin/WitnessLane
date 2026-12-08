// Defines the messages shared by the review controller and worker

import type { RetainedFailedCheck } from "../../core/evidence/failed-checks";
import type { TimelineReview } from "../../core/review/recording";
import type { NativeRecordingBundle } from "../../core/recording/native";
import type { ValidatedTrace } from "../../core/trace";

export interface ReviewWork {
  readonly trace: ValidatedTrace;
  readonly evidence: NativeRecordingBundle | undefined;
  readonly checks: readonly RetainedFailedCheck[] | undefined;
}

export type ReviewReply = { readonly kind: "ready"; readonly result: TimelineReview } |
  { readonly kind: "error"; readonly message: string };
