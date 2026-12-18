// Follow an original pointer and its possible replacement through same-address reuse
import { z } from "zod";
import { analyzeHeapEvidence } from "../../../../src/core/heap/analyze";
import type { HeapEvidence } from "../../../../src/core/heap/evidence";

export const lifetime = z.strictObject({
  outcome: z.enum(["pending", "freed", "resized", "failed"]), replacement: z.boolean(),
  pointer: z.enum(["original", "replacement", "unknown"]), reversed: z.boolean(), partial: z.boolean(),
});

export function checkLifetime({ outcome, replacement, pointer, reversed, partial }: z.infer<typeof lifetime>) {
  const base = { threadId: "worker", segment: "s", siteId: "site" };
  const block = { address: "4096", allocator: "c-malloc" };
  const events: HeapEvidence["events"] = [
    { ...base, kind: "heapallocate", id: "alloc", sequence: "1", heap: { ...block, allocationId: "original", size: "8" } },
    { ...base, kind: "heapfreeattempt", id: "release", sequence: "2", heap: { ...block, allocationId: "original",
      ...(outcome === "freed" ? {} : { operation: "realloc" as const }) } },
  ];
  if (outcome !== "pending") events.push({ ...base, kind: "heapfreecomplete", id: "done", sequence: "3",
    heap: { attemptId: "release", ...(outcome === "freed" ? {} : { released: outcome === "resized" }) } });
  if (replacement) events.push({ ...base, kind: "heapallocate", id: "reuse", sequence: "4",
    heap: { ...block, allocationId: "replacement", size: "8" } });
  events.push({ ...base, kind: "heapaccess", id: "use", sequence: "5", heap: {
    allocationId: pointer === "unknown" ? null : pointer, address: block.address, widthBytes: 4,
    mode: "read", atomicity: "non-atomic", phase: "before",
  } });
  const analysis = analyzeHeapEvidence({ runId: "run", events: reversed ? events.reverse() : events, edges: [],
    coverage: { allocations: true, deallocations: true, accesses: !partial, ordering: true, provenance: true } });
  const rule = analysis.rules.find(item => item.rule === "heap-use-after-free")!;
  const stale = pointer === "original" && (outcome === "freed" || outcome === "resized");
  // A local witness survives coverage loss, while a missing completion proves nothing
  const incomplete = partial || pointer === "unknown" || outcome === "pending";
  if (rule.status !== (incomplete ? "incomplete" : stale ? "findings" : "no-witness")) return false;
  return stale ? rule.findings.length === 1 && rule.findings[0]!.allocationId === "original" &&
    rule.findings[0]!.releaseEventId === "release" && rule.findings[0]!.attemptEventId === "use" : rule.findings.length === 0;
}
