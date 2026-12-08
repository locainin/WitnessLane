// Gates C qualification on validated semantic preflight evidence

import { CPreflightSchema, cPreflightSourceMatches } from "../capture/c-preflight";
import { recordedBuildCoversUnits } from "../recording/build-receipt";
import type { NativeRecordingBundle, ValidatedNativeTrace } from "../recording/native";
import type { ValidatedTrace } from "../trace";

export function cPreflightQualified(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined): boolean {
  if (!trace.bundle.sources.some(({ id }) => id === "c")) return true;
  if (!evidence || !("envelope" in trace) || (trace as ValidatedNativeTrace).envelope !== evidence || evidence.timeline !== trace.bundle) return false;
  const parsed = CPreflightSchema.safeParse(evidence.cPreflight);
  const original = trace.bundle.sources.find(({ id }) => id === "original");
  const source = trace.bundle.sources.find(({ id }) => id === "c-original");
  // A source match alone does not identify the compiler used for the build
  return parsed.success && !!evidence.buildReceipt && evidence.buildReceipt.tools.clang === parsed.data.compilerSha256 &&
    recordedBuildCoversUnits(evidence.buildReceipt, ["c"]) &&
    !!original && !!source && cPreflightSourceMatches(parsed.data, original.text, source);
}
