// Rejects evidence that contradicts a certified thread-only profile
// Keeps unmodeled synchronization out of lifetime and race qualification

import { isPthreadBarrierOperation, isPthreadOperation, type CompilerInventory } from "../../capture/compiler-inventory";
import { processBoundaryCoverageGap, supervisedLaunchClosed } from "../../coverage/process-boundary";
import type { NativeRecordingBundle } from "../../recording/native";
import type { ValidatedTrace } from "../../trace";

export function closedRaceCoverageGap(trace: ValidatedTrace, inventory: CompilerInventory,
  profile: "closed-c" | "mixed-custody" = "closed-c", evidence?: NativeRecordingBundle): string | null {
  if ((!evidence && inventory.skipped.some((site) => site.operation === "process-boundary")) ||
      (processBoundaryCoverageGap(evidence, trace) && !supervisedLaunchClosed(evidence, trace))) {
    return "A possible process boundary leaves memory and synchronization outside the recorded process unqualified.";
  }
  return raceCoverageCandidateGap(trace, inventory, profile);
}

// Checking the modeled operations does not establish process coverage
export function raceCoverageCandidateGap(trace: ValidatedTrace, inventory: CompilerInventory,
  profile: "closed-c" | "mixed-custody" = "closed-c"): string | null {
  if (profile === "closed-c" &&
      (trace.bundle.sources.some(({ id }) => id === "rust") || inventory.sites.some((site) => site.language !== "c"))) {
    return "Rust or mixed compilation needs a separate complete thread and synchronization certificate; the available certificate covers a single C unit.";
  }
  if (inventory.skipped.some((site) => site.operation === "atomic-fence")) {
    return "Atomic fence ordering is not modeled; execution of the compiler candidate is unknown.";
  }
  if (inventory.skipped.some((site) => site.operation === "atomic-rmw" || site.operation === "compare-exchange" ||
      site.operation === "atomic-pointer-provenance" || ((site.operation === "load" || site.operation === "store") &&
        (site.reason === "unsupported-operation" || site.reason === "unsupported-order"))) || inventory.sites.some((site) => site.atomic) ||
      trace.bundle.events.some((event) => event.memory?.atomicity === "atomic")) {
    return "Atomic ordering and read-from evidence is not qualified for independent race comparison.";
  }
  // Authored barrier probes and non-closed mutex operations stay outside the certified profile
  const hasUnsupportedPthread = inventory.sites.some((site) => {
    if (site.kind === "pthread-barrier") return true;
    if (site.kind !== "pthread") return false;
    if (profile !== "closed-c") return true;
    return !(site.closedLockSite || site.closedUnlockSite);
  });
  if (trace.bundle.events.some((event) => event.kind.startsWith("barrier")) ||
      hasUnsupportedPthread ||
      inventory.skipped.some((site) => isPthreadOperation(site.operation) || isPthreadBarrierOperation(site.operation))) {
    return "Mutex or barrier synchronization is outside the compiler-certified thread-only profile.";
  }
  if (inventory.sites.some((site) => site.kind === "module-load")) {
    return "A dynamic module can introduce synchronization outside the compiler-certified thread-only profile.";
  }
  return null;
}
