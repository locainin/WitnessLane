// Checks the execution profile returned by an isolated guest
// Rejects missing or changed profiles before publishing evidence
// Keeps invalid JSON outside the recording validation path

import type { ObservationProfile } from "../../../core/capture/options";
import { parseUnambiguousJson } from "../../../core/recording/input";

export function matchesWorkerProfile(recording: string, expected: ObservationProfile): boolean {
  try {
    const value = parseUnambiguousJson(recording);
    return typeof value === "object" && value !== null && "observationProfile" in value && value.observationProfile === expected;
  } catch {
    return false;
  }
}
