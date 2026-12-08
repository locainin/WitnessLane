// Projects qualified heap observations into the fixed system checks
// Preserves sequence gaps and original source-site identities

import { checkName, checkOutcome, finding } from "../../review/check-registry";
import { projectHeapEvidence } from "./projection";
import type { HeapRuleId } from "../evidence";
import type { NativeRecordingBundle, RawCaptureChannels } from "../../recording/native";
import type { ValidatedTrace } from "../../trace";
import { traceIndex } from "../../trace/indexing";

type Outcome = ReturnType<typeof checkOutcome>;
export function heapChecks(trace: ValidatedTrace, channels?: RawCaptureChannels,
  evidence?: NativeRecordingBundle): Partial<Record<HeapRuleId, Outcome>> {
  const projection = projectHeapEvidence(trace, channels, evidence);
  if ("checks" in projection) return projection.checks;
  const { result, firstUnbound, firstOmitted, lastOmitted, anchorLimit, reallocLimits } = projection;
  const index = traceIndex(trace);
  const checks: Partial<Record<HeapRuleId, Outcome>> = {};
  for (const rule of result.rules) {
    const findings = rule.findings.map((item) => {
      const eventIds = [...new Set([item.allocationEventId, item.releaseEventId, ...item.orderingEvidence, item.attemptEventId]
        .filter((id): id is string => id !== null && index.eventsById.has(id)))];
      const siteIds = [...new Set([item.allocationSiteId, item.releaseSiteId, item.attemptSiteId]
        .filter((id): id is string => id !== null))];
      return finding(rule.rule, `${rule.rule}:${item.attemptEventId}`, checkName(rule.rule), eventIds, { siteIds,
        detail: { kind: "allocation", generation: item.allocationId, address: item.address,
          allocationEventId: item.allocationEventId, releaseEventId: item.releaseEventId, attemptEventId: item.attemptEventId,
          reasons: item.reasons } });
    });
    const limitation = "Qualified libc allocations require proven pointer lineage; standard Rust global allocations are tracked with layout for cross-allocator and layout checks. Supported libc paths include verified local helpers, direct C/Rust borrows, single-store private C slots, qualified direct C pthread start arguments and their verified cross-language borrows. Unresolved aliases, custom Rust global allocators and other cross-thread pointer transfers remain unassessed.";
    const reallocNote = reallocLimits.size ? ` Unassessed: ${[...reallocLimits].join(", ")}.` : "";
    const reason = `${rule.reason ?? (rule.status === "invalid" ? "The heap evidence is invalid." : "Heap evidence is incomplete.")} ${limitation}${reallocNote}${firstUnbound ? ` Heap observations from ${firstUnbound} lack matching raw evidence.` : ""}${firstOmitted ? ` The heap ordering edge limit was reached; relations from ${firstOmitted} through ${lastOmitted} remain unassessed.` : ""}${anchorLimit ? " The heap ordering anchor limit was reached; later relations remain unassessed." : ""}`;
    checks[rule.rule] = checkOutcome(findings, rule.evaluated, reason);
  }
  return checks;
}
