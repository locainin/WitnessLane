// Checks the C thread custody certificate against its recorded execution
// Keeps the positive custody proof separate from complete race coverage

import { CompilerInventorySchema, cThreadSourcesMatch, qualifiedThreadCallSites, type CompilerInventory } from "../../capture/compiler-inventory";
import { nativeAccessEvidence, type NativeAccessEvidence } from "../../evidence/native-access-context";
import { nativeBarrierCandidates } from "../../ordering/barriers";
import type { NativeRecordingBundle, RawCaptureChannels } from "../../recording/native";
import type { ValidatedTrace } from "../../trace";

export function cThreadCustody(trace: ValidatedTrace, channels: RawCaptureChannels | undefined,
  recording: NativeRecordingBundle | undefined, access?: NativeAccessEvidence):
  { inventory: CompilerInventory; callSites: ReadonlyMap<string, "create" | "join"> } | null {
  if (!recording?.compilerInventory?.cThreadCustody) return null;
  const inventory = CompilerInventorySchema.safeParse(recording.compilerInventory);
  const retained = recording.rawChannels;
  if (!recording.compilerObserver || !channels || !retained || !inventory.success ||
      !cThreadSourcesMatch(trace.bundle.sources, inventory.data.cThreadCustody) ||
      !cThreadSourcesMatch(recording.timeline.sources, inventory.data.cThreadCustody) ||
      recording.observationProfile !== "observe" || recording.captureOptions?.focus ||
      (recording.captureOptions?.profile !== undefined && recording.captureOptions.profile !== "observe") ||
      recording.timeline.runId !== trace.bundle.runId || recording.timeline.process.nativeId !== trace.bundle.process.nativeId ||
      recording.timeline.instrumentation.siteMapHash !== trace.bundle.instrumentation.siteMapHash ||
      trace.bundle.supervisor.completeness !== "complete" || trace.bundle.supervisor.termination !== "exited" ||
      recording.timeline.supervisor.completeness !== "complete" || recording.timeline.supervisor.termination !== "exited" ||
      trace.hasRepresentedEvidenceLoss ||
      channels.events.truncated || channels.native.truncated || retained.events.truncated || retained.native.truncated ||
      channels.events.text !== retained.events.text || channels.native.text !== retained.native.text) return null;
  // Each compiled handoff must still map to its authored source operation
  const sites = inventory.data.cThreadHandoffSites;
  const callSites = sites && qualifiedThreadCallSites(trace.bundle, sites);
  if (!callSites?.size) return null;
  const receipt = access ?? nativeAccessEvidence(trace, channels, recording);
  if (!receipt?.rootLibcProvider || !receipt.rootCThreadCustodyProvider) return null;
  // A real libc barrier still needs a valid recorded lifetime
  if (trace.bundle.events.some((event) => event.kind.startsWith("barrier")) &&
      !nativeBarrierCandidates(trace, channels).historyValid) return null;
  return { inventory: inventory.data, callSites };
}
