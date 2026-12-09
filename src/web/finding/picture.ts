// Presents native findings using retained event or journal witnesses
// Links every displayed operation to its recorded source
// Leaves missing timeline positions visibly unresolved

import type { NativeFinding } from "../../core/review/check-registry";
import type { HeapFindingReason } from "../../core/heap/evidence";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { isWrappedSite } from "../../core/trace/site-id";
import { eventName } from "../event-display";
import { nativeFindingAnchor } from "./position";
import type { Picture } from "../interaction/picture";
import { siteExcerpt } from "../source/excerpt";
import { threadToken } from "../visual-encoding";
import { formatHexAddress } from "../display";

function siteLocation(site: ValidatedTrace["bundle"]["siteMap"][number] | undefined): string {
  if (!site) return "Source unavailable";
  if (isWrappedSite(site.id)) return "Runtime interposition";
  return `${site.original ? "Original" : "Recorded"} line ${(site.original ?? site).range.startLine}`;
}

const allocationReasons: Record<HeapFindingReason, string> = {
  "interior-pointer": "The release used a pointer inside the allocation.",
  "non-base-pointer": "The release pointer differs from the allocation base.",
  "allocator-mismatch": "The release used an incompatible allocator.",
  "layout-mismatch": "The supplied release layout differs from the allocation layout.",
  "stack-pointer": "The release attempted to deallocate a stack pointer.",
  "global-pointer": "The release attempted to deallocate a pointer to global storage.",
  "repeated-release": "The second release was attempted after this generation's release completed.",
  "released-allocation": "The attempted access refers to a released allocation generation.",
};

function sameAddressAllocations(trace: ValidatedTrace, release: TraceEvent, attempt: TraceEvent,
  generation: string, address: string, select: (event: TraceEvent) => void): { objects: NonNullable<Picture["relatedObjects"]>; omitted: number } {
  if (release.threadId !== attempt.threadId) return { objects: [], omitted: 0 };
  const events = traceIndex(trace).eventsByThread.get(release.threadId) ?? [];
  const first = events.findIndex((event) => event.id === release.id);
  const last = events.findIndex((event) => event.id === attempt.id);
  if (first < 0 || last <= first) return { objects: [], omitted: 0 };
  const objects: NonNullable<Picture["relatedObjects"]> = [];
  let count = 0;
  for (let i = first + 1; i <= last; i++) {
    const event = events[i]!;
    // A sequence gap prevents claiming that the surrounding lifetime is complete
    if (BigInt(event.sequence) !== BigInt(events[i - 1]!.sequence) + 1n) return { objects: [], omitted: 0 };
    const heap = event.heap;
    if (i >= last || event.kind !== "heapallocate" || !heap || !("size" in heap) ||
        heap.address !== address || heap.allocationId === generation) continue;
    count++;
    if (objects.length >= 3) continue;
    const base = BigInt(heap.address);
    objects.push({ object: `Same-address allocation · generation ${heap.allocationId}`,
      address: `${formatHexAddress(base)} to ${formatHexAddress(base + BigInt(heap.size))} (exclusive)`,
      value: `${heap.size} bytes`,
      note: "Allocated after the completed release and before the access attempt. Current occupancy is not established.",
      select: () => select(event) });
  }
  return { objects, omitted: count - objects.length };
}

export function nativeFindingPicture(trace: ValidatedTrace, finding: NativeFinding,
  select: (event: TraceEvent) => void): Picture | null {
  const index = traceIndex(trace);
  const ids = [...new Set(finding.eventIds)];
  const events = ids.flatMap((id) => {
    const event = index.eventsById.get(id);
    return event ? [event] : [];
  }).sort((a, b) => index.eventPositions.get(a.id)! - index.eventPositions.get(b.id)!);
  const anchor = nativeFindingAnchor(trace, finding);
  const detail = finding.detail;
  const lanes: Picture["lanes"] = [];
  for (const threadId of new Set(events.map((event) => event.threadId))) {
    const thread = threadToken(trace, threadId);
    const selected = events.filter((event) => event.threadId === threadId);
    lanes.push({ thread: thread.label, color: thread.className, source: "Retained witness operations",
      direction: "context",
      active: selected.some((event) => event.id === anchor?.id), operations: selected.map((event) => {
        const site = index.sitesById.get(event.siteId ?? "");
        const callable = site && index.callablesById.get(site.callableId ?? "");
        const role = detail?.kind !== "allocation" ? "" : event.id === detail.allocationEventId ? "Allocation · "
          : event.id === detail.releaseEventId ? finding.checkId === "double-free" ? "First release attempt · " : "Release · "
          : event.id === detail.attemptEventId ? finding.checkId === "double-free" ? "Second release attempt · " : "Invalid attempt · "
          : finding.checkId === "double-free" && event.kind === "heapfreecomplete" && event.heap && "attemptId" in event.heap &&
            event.heap.attemptId === detail.releaseEventId && event.heap.released !== false ? "First release completed · " : "";
        const isWrap = isWrappedSite(site?.id);
        let opRole: "allocate" | "release" | "complete" | "violation" | undefined;
        let roleBadge: string | undefined;
        if (detail?.kind === "allocation") {
          if (event.id === detail.allocationEventId) {
            opRole = "allocate";
            roleBadge = "ALLOC";
          } else if (event.id === detail.attemptEventId) {
            opRole = "violation";
            roleBadge = finding.checkId === "heap-use-after-free" ? "STALE ACCESS"
              : finding.checkId === "double-free" ? "DOUBLE FREE" : "INVALID FREE";
          } else if (event.id === detail.releaseEventId) {
            opRole = "release";
            roleBadge = finding.checkId === "double-free" ? "FIRST FREE" : "FREE";
          } else if (event.kind === "heapfreecomplete") {
            opRole = "complete";
            roleBadge = "RETIRED";
          }
        }
        const excerpt = site && !isWrap ? siteExcerpt(trace.bundle, site) : undefined;
        return { label: `${role}${eventName(event)}${event.value === null ? "" : ` ${event.value}`}`,
          functionName: callable?.name ?? site?.label ?? "Recorded operation",
          location: siteLocation(site),
          eventId: event.id, select: () => select(event),
          ...(opRole ? { role: opRole } : {}),
          ...(roleBadge ? { roleBadge } : {}),
          ...(site?.language ? { language: site.language } : {}),
          ...(excerpt ? { excerpt } : {}) };
      }) });
  }
  if (!anchor && !lanes.length) return null;
  const missing = ids.length - events.length;
  let note = missing ? `${missing} supporting ${missing === 1 ? "event is" : "events are"} unavailable in the timeline.`
    : "Each operation links to a retained event.";
  if (detail?.kind === "allocation" && !anchor) note += " The finding's attempt has no retained replay position.";
  let object = "Recorded evidence";
  let value = `${events.length} retained ${events.length === 1 ? "operation" : "operations"}`;
  let address: string | undefined;
  let relatedObjects: Picture["relatedObjects"];
  if (detail?.kind === "allocation") {
    const attempt = events.find((event) => event.id === detail.attemptEventId);
    const provenance = attempt?.kind === "heapfreeattempt" && attempt.heap && "provenance" in attempt.heap ? attempt.heap.provenance : undefined;
    object = detail.generation !== null ? `Allocation generation ${detail.generation}`
      : provenance === "stack" ? "Stack pointer release"
      : provenance === "global" ? "Global storage release"
      : "Allocation generation unresolved";
    address = formatHexAddress(detail.address);
    const allocation = events.find((event) => event.id === detail.allocationEventId && event.kind === "heapallocate")?.heap;
    const formatLayout = (layout: { size: string; alignment: string } | null | undefined): string => layout
      ? ` · size ${layout.size} · alignment ${layout.alignment}` : "";
    if (allocation && "size" in allocation) {
      const base = BigInt(allocation.address);
      const end = base + BigInt(allocation.size);
      const completion = events.find((event) => event.kind === "heapfreecomplete" && event.heap &&
        "attemptId" in event.heap && event.heap.attemptId === detail.releaseEventId && event.heap.released !== false);
      value = `${allocation.size} bytes · ${completion ? "Release completed" : "Allocation observed"}`;
      address = `${formatHexAddress(base)} to ${formatHexAddress(end)} (exclusive)`;
      if (detail.address !== allocation.address) note = `Attempt address ${formatHexAddress(detail.address)}. ${note}`;
      if (finding.checkId === "heap-use-after-free" && detail.generation && attempt?.kind === "heapaccess" &&
          attempt.heap && "widthBytes" in attempt.heap && attempt.heap.allocationId === detail.generation) {
        note += ` Recorded pointer origin at the access: generation ${detail.generation}. Pointer capture is not linked to this generation in retained evidence.`;
        note += ` Access attempt: ${attempt.heap.mode} · ${attempt.heap.widthBytes} bytes at ${formatHexAddress(attempt.heap.address)} · completion not established.`;
        if (completion) {
          const reuse = sameAddressAllocations(trace, completion, attempt, detail.generation, allocation.address, select);
          relatedObjects = reuse.objects;
          if (reuse.omitted) note += ` ${reuse.omitted} more same-address allocations are hidden.`;
        }
      }
      if (finding.checkId === "invalid-free" && attempt?.kind === "heapfreeattempt" && attempt.heap && "allocator" in attempt.heap) {
        note += ` Allowed release: base ${formatHexAddress(base)} · allocator ${allocation.allocator ?? "unresolved"}${formatLayout(allocation.layout)}.`;
        note += ` Attempt: ${formatHexAddress(attempt.heap.address)} · allocator ${attempt.heap.allocator ?? "unresolved"}${formatLayout(attempt.heap.layout)}.`;
      }
    } else if (finding.checkId === "invalid-free" && attempt?.kind === "heapfreeattempt" && attempt.heap && "allocator" in attempt.heap) {
      note += ` Attempt: ${formatHexAddress(attempt.heap.address)} · allocator ${attempt.heap.allocator ?? "unresolved"}${formatLayout(attempt.heap.layout)}${provenance ? ` · provenance ${provenance}` : ""}.`;
    }
    note = [...detail.reasons.map((reason) => allocationReasons[reason]), note].join(" ");
  }
  if (new Set(events.map((event) => event.threadId)).size > 1) {
    note += " Replay order alone does not establish cross-thread ordering.";
  }
  if (finding.qualification) note = `Process coverage is unproved; this is a diagnostic. ${note}`;
  return { title: `${finding.title}${finding.qualification ? " · process-unproved" : ""}`, scene: "native", lanes, object, value, note, finding: true,
    ...(address ? { address } : {}), ...(relatedObjects?.length ? { relatedObjects } : {}),
    ...(anchor ? { replayPosition: { trace, cursor: index.eventPositions.get(anchor.id)! } } : {}) };
}
