// Tracks the inputs used to decide whether replay evidence is qualified

import type { ValidatedNativeTrace } from "../recording/native";
import type { ValidatedTrace } from "../trace";
import { isFrozenSnapshot } from "../trace/snapshot";

export interface ReplayQualificationInputs {
  readonly evidence: ValidatedNativeTrace["envelope"] | undefined;
  readonly bundle: ValidatedTrace["bundle"];
  readonly consistency: ValidatedNativeTrace["semanticConsistency"] | undefined;
  readonly loss: boolean;
  readonly cacheable: boolean;
}

export function replayQualificationCacheInputs(trace: ValidatedTrace, cached?: ReplayQualificationInputs): ReplayQualificationInputs {
  const evidence = "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
  const bundle = trace.bundle;
  const consistency = "semanticConsistency" in trace ? (trace as ValidatedNativeTrace).semanticConsistency : undefined;
  const loss = trace.hasRepresentedEvidenceLoss;
  // Shallow freezing is not enough to protect nested evidence
  const cacheable = Object.isFrozen(trace) && (!evidence || isFrozenSnapshot(evidence));
  // Reuse the existing key without allocating on a cache hit
  if (cacheable && cached?.cacheable && cached.evidence === evidence && cached.bundle === bundle &&
      cached.consistency === consistency && cached.loss === loss) return cached;
  return { evidence, bundle, consistency, loss, cacheable };
}
