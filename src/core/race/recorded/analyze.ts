// Assesses whether a normal recording can enter independent race analysis
// Separates observed accesses and matched candidates from evaluated occurrences
// Keeps missing lifetime and synchronization evidence explicit

import { isMemoryAccess } from "../../trace/memory-access";
import { compilerSiteId, type CompilerSite } from "../../capture/compiler-inventory";
import { orderingGraph } from "../../ordering/graph";
import { nativeBarrierCandidates } from "../../ordering/barriers";
import { recordedNativeRace } from "./native-model";
import { analyzeRuntimeDataRaces } from "./runtime-race";
import { onlyScopeStackDrops } from "../../authority";
import { qualifiedStaticStorage } from "./storage";
import { orderedAddressPairs } from "./address-pairs";
import type { NativeRaceFinding } from "../native/model";
import type { NativeRecordingBundle } from "../../recording/native";
import type { TraceEvent, ValidatedTrace } from "../../trace";

import type { ExcludedAccessSite } from "../../review/check-registry";

export interface RecordedRaceAnalysis {
  readonly excludedAccessSites?: readonly ExcludedAccessSite[];
  readonly status: "finding" | "incomplete" | "unsupported" | "not-run";
  readonly observedAccesses: number;
  readonly disjointAccesses?: number;
  readonly evaluatedOccurrences: number;
  readonly occurrenceKind?: "ordered-address-pairs";
  readonly findings: readonly NativeRaceFinding[];
  readonly reason: string;
}

function sameLocation(first: CompilerSite, second: CompilerSite): boolean {
  return first.language === second.language && first.functionName === second.functionName &&
    first.line === second.line && first.column === second.column;
}

interface Interval { readonly thread: string; readonly start: bigint; readonly end: bigint }
interface Prefix { readonly first: Interval; readonly second: Interval | null }
function crossThreadOverlaps(trace: ValidatedTrace): (thread: string, start: bigint, end: bigint) => boolean {
  const intervals: Interval[] = [];
  for (const event of trace.orderedEvents) {
    if (event.memory) {
      const start = BigInt(event.memory.address);
      intervals.push({ thread: event.threadId, start, end: start + BigInt(event.memory.widthBytes) });
    } else if (event.kind === "heapaccess" && event.heap && "widthBytes" in event.heap) {
      const start = BigInt(event.heap.address);
      intervals.push({ thread: event.threadId, start, end: start + BigInt(event.heap.widthBytes) });
    } else if (event.kind === "heapallocate" && event.heap && "size" in event.heap) {
      const start = BigInt(event.heap.address);
      const end = start + BigInt(event.heap.size);
      if (end > start) intervals.push({ thread: event.threadId, start, end });
    } else if (event.kind === "heapfreeattempt" && event.heap && "allocator" in event.heap) {
      const start = BigInt(event.heap.address);
      intervals.push({ thread: event.threadId, start, end: start + 1n });
    }
  }
  intervals.sort((first, second) => first.start < second.start ? -1 : first.start > second.start ? 1 : 0);
  const prefixes: Prefix[] = [];
  let first: Interval | null = null;
  let second: Interval | null = null;
  for (const item of intervals) {
    if (!first) first = item;
    else if (item.thread === first.thread) {
      if (item.end > first.end) first = item;
    } else if (second && item.thread === second.thread) {
      if (item.end > second.end) second = item;
    } else if (item.end > first.end) {
      second = first;
      first = item;
    } else if (!second || item.end > second.end) second = item;
    if (second && second.end > first.end) [first, second] = [second, first];
    prefixes.push({ first, second });
  }
  return (thread, start, end) => {
    let lower = 0;
    let upper = intervals.length;
    while (lower < upper) {
      const middle = (lower + upper) >>> 1;
      if (intervals[middle]!.start < end) lower = middle + 1;
      else upper = middle;
    }
    const prefix = prefixes[lower - 1];
    const candidate = prefix?.first.thread === thread ? prefix.second : prefix?.first;
    return candidate !== null && candidate !== undefined && candidate.end > start;
  };
}

function matchedLocalAccesses(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined): number {
  // Focused capture can omit a release between retained access sites
  if (!evidence?.compilerObserver || !evidence.compilerInventory || evidence.captureOptions?.focus) return 0;
  const sites = new Map(evidence.compilerInventory.sites.map((site) => [compilerSiteId(site), site]));
  const overlaps = crossThreadOverlaps(trace);
  const threads = new Map<string, TraceEvent[]>();
  for (const event of trace.orderedEvents) {
    const events = threads.get(event.threadId) ?? [];
    events.push(event);
    threads.set(event.threadId, events);
  }
  let matched = 0;
  for (const events of threads.values()) {
    const live = new Map<string, { address: bigint; end: bigint; site: CompilerSite; openedAt: number }>();
    const opaqueReleases = new Map<bigint, number>();
    for (const [index, event] of events.entries()) {
      const heap = event.heap;
      const site = sites.get(event.siteId ?? "");
      if (event.kind === "heapallocate" && heap && "size" in heap && site?.kind === "heapallocate" &&
          heap.allocationId === event.id && heap.allocator === "c-malloc") {
        const address = BigInt(heap.address);
        const end = address + BigInt(heap.size);
        if (end > address && end <= 1n << 64n) live.set(event.id, { address, end, site, openedAt: index });
      } else if (event.kind === "heapfreeattempt" && heap && "allocator" in heap) {
        if (heap.allocationId) live.delete(heap.allocationId);
        // An opaque release invalidates earlier generations at this base
        else opaqueReleases.set(BigInt(heap.address), index);
      } else if (event.kind === "heapaccess" && heap && "widthBytes" in heap && heap.allocationId && site?.kind === "heapaccess") {
        const allocation = live.get(heap.allocationId);
        const following = events[index + 1];
        const accessSite = following && sites.get(following.siteId ?? "");
        const memory = following?.memory;
        if (!allocation || !following || !accessSite || !memory ||
            (opaqueReleases.get(allocation.address) ?? -1) > allocation.openedAt ||
            BigInt(following.sequence) !== BigInt(event.sequence) + 1n || !sameLocation(site, accessSite) ||
            allocation.site.functionName !== site.functionName || allocation.site.language !== site.language ||
            memory.address !== heap.address || memory.widthBytes !== heap.widthBytes || memory.atomicity !== heap.atomicity ||
            (heap.mode === "read" && following.kind !== "valueread") ||
            (heap.mode === "write" && following.kind !== "valuewrite") ||
            (heap.mode === "read-write" && following.kind !== "atomicrmw" && following.kind !== "atomiccompareexchange")) continue;
        const address = BigInt(heap.address);
        if (address >= allocation.address && address + BigInt(heap.widthBytes) <= allocation.end &&
            !overlaps(event.threadId, allocation.address, allocation.end)) matched++;
      }
    }
  }
  return matched;
}

export function analyzeRecordedDataRaces(trace: ValidatedTrace, evidence?: NativeRecordingBundle): RecordedRaceAnalysis {
  const observedAccesses = trace.orderedEvents.filter(isMemoryAccess).length;
  const result = { observedAccesses, evaluatedOccurrences: 0, findings: [] as const };
  if (evidence && (evidence.timeline.runId !== trace.bundle.runId ||
      evidence.timeline.process.nativeId !== trace.bundle.process.nativeId ||
      evidence.timeline.instrumentation.siteMapHash !== trace.bundle.instrumentation.siteMapHash)) return { ...result, status: "incomplete",
    reason: "Supplementary evidence belongs to a different recording." };
  if (evidence?.rawChannels?.events.truncated) {
    const runtime = analyzeRuntimeDataRaces(trace, evidence);
    if (runtime && runtime.findings.length > 0) {
      return { observedAccesses, evaluatedOccurrences: runtime.evaluatedPairs, findings: runtime.findings,
        status: "finding", reason: runtime.reason };
    }
    return { ...result, status: "incomplete",
      reason: "The recorded event channel is truncated, so access and thread evidence is incomplete." };
  }
  if (evidence?.rawChannels?.native.truncated) return { ...result, status: "incomplete",
    reason: "The native journal is truncated, so synchronization evidence is incomplete." };
  const scopeDropsOnly = onlyScopeStackDrops(trace, evidence);
  if ((trace.bundle.coverage.memory?.droppedEvents ?? 0) > 0 && !scopeDropsOnly) return { ...result, status: "incomplete",
    reason: "Capture loss includes dropped memory observations." };
  if (trace.bundle.supervisor.completeness === "incomplete" && !scopeDropsOnly && trace.bundle.coverage.eventKinds.includes("threadstart")) {
    const started = new Set(trace.orderedEvents.filter((event) => event.kind === "threadstart").map((event) => event.threadId));
    if (trace.orderedEvents.some((event) => !started.has(event.threadId))) return { ...result, status: "incomplete",
      reason: "A thread-start event was not recorded for an observed thread, so its lifetime is incomplete." };
  }
  if (trace.bundle.supervisor.termination === "timeout") return { ...result, status: "incomplete",
    reason: "Capture ended at the deadline. The retained execution is incomplete for race analysis." };
  if (trace.hasRepresentedEvidenceLoss && !scopeDropsOnly) return { ...result, status: "incomplete",
    reason: "Incomplete capture evidence prevents qualification of the recorded accesses." };
  const coverage = trace.bundle.coverage.memory?.status;
  if (coverage === "unsupported") return { ...result, status: "unsupported", reason: "Memory observation was unsupported." };
  if (coverage === "disabled") return { ...result, status: "not-run", reason: "Memory observation was disabled." };
  if (coverage === undefined) return { ...result, status: "not-run", reason: "Memory observation coverage is unavailable." };
  if (coverage === "incomplete" && !scopeDropsOnly) return { ...result, status: "incomplete", reason: "Memory observation coverage is incomplete." };
  if (!observedAccesses) return { ...result, status: "not-run", reason: "No memory access was retained for evaluation." };
  const qualified = recordedNativeRace(trace, evidence);
  const singleCCustodyOnly = !!evidence?.compilerInventory?.cThreadCustody &&
    !evidence.compilerInventory.cThreadCustody.rustSourceSha256 &&
    !evidence.compilerInventory.closedThreadProfile;
  if (qualified && !("coverageGap" in qualified) && (!singleCCustodyOnly || qualified.findings.length > 0)) {
    const profile = evidence?.compilerInventory?.cThreadCustody?.rustSourceSha256 ? "C-hosted Rust leaf" : "C";
    const reason = `The compiler-certified ${profile} thread-only static-storage subset was analyzed; other accesses remain unassessed.${qualified.reason ? ` ${qualified.reason}` : ""}`;
    if (qualified.findings.length > 0) {
      return { observedAccesses, evaluatedOccurrences: qualified.evaluatedPairs, excludedAccessSites: qualified.excludedAccessSites, findings: qualified.findings,
        status: "finding", reason };
    }
    const runtime = analyzeRuntimeDataRaces(trace, evidence);
    if (runtime && runtime.findings.length > 0) {
      return { observedAccesses, evaluatedOccurrences: runtime.evaluatedPairs, findings: runtime.findings,
        status: "finding", reason: runtime.reason };
    }
    return { observedAccesses, evaluatedOccurrences: qualified.evaluatedPairs, excludedAccessSites: qualified.excludedAccessSites, findings: qualified.findings,
      status: "incomplete", reason };
  }
  const runtime = analyzeRuntimeDataRaces(trace, evidence);
  if (runtime && runtime.findings.length > 0) {
    return { observedAccesses, evaluatedOccurrences: runtime.evaluatedPairs, findings: runtime.findings,
      status: "finding", reason: runtime.reason };
  }
  if (runtime?.uncertainPairs) return { ...result, status: "incomplete", reason: runtime.reason };
  if (runtime?.evaluatedPairs) return { ...result, status: "incomplete", evaluatedOccurrences: runtime.evaluatedPairs,
    reason: runtime.reason };
  // Do not count skipped addresses or manufacture clock comparisons for disjoint accesses
  if (runtime?.disjointAccesses === observedAccesses && !scopeDropsOnly) {
    return { ...result, status: "incomplete", disjointAccesses: observedAccesses,
      reason: `No conflicting address overlap across threads in ${observedAccesses} accesses.` };
  }
  if (qualified && "coverageGap" in qualified) return { ...result, status: "incomplete", reason: qualified.coverageGap };
  const barriers = nativeBarrierCandidates(trace, evidence?.rawChannels);
  const barrierNote = barriers.status === "incomplete" ? ` Barrier evidence: ${barriers.reason}` : "";
  const staticStorage = qualifiedStaticStorage(trace, evidence);
  const graph = orderingGraph(trace, evidence?.rawChannels, evidence);
  const ordered = orderedAddressPairs(trace, graph);
  const fence = evidence?.compilerInventory?.skipped.some((site) => site.operation === "atomic-fence");
  if (ordered.count || ordered.exhausted) {
    const count = ordered.count;
    const storageNote = staticStorage.size
      ? `${staticStorage.size} recorded ${staticStorage.size === 1 ? "access has" : "accesses have"} qualified static storage; complete storage and synchronization coverage remain unqualified.`
      : "shared storage lifetimes and complete synchronization remain unqualified.";
    const mutexNote = ordered.mutexOrdered ? " Qualified mutex handoffs ordered at least one of these pairs." : "";
    return { ...result, evaluatedOccurrences: count, occurrenceKind: "ordered-address-pairs", status: "incomplete",
      reason: `Qualified synchronization paths ordered ${count} overlapping address ${count === 1 ? "pair" : "pairs"}; ${storageNote}${mutexNote}${ordered.exhausted ? " The bounded pair search was exhausted." : ""}${fence ? " Atomic fence ordering is not modeled; execution of the compiler candidate is unknown." : ""}${barrierNote}` };
  }
  if (fence) {
    return { ...result, status: "incomplete", reason: "Atomic fence ordering is not modeled; execution of the compiler candidate is unknown." };
  }
  const staticAccesses = staticStorage.size;
  if (staticAccesses) {
    const missing = evidence?.compilerInventory?.closedThreadProfile
      ? "The capture profile or runtime evidence did not qualify for independent comparison."
      : "The compiler did not certify complete thread lifecycle and synchronization coverage for this recording.";
    return { ...result, status: "incomplete",
      reason: `Qualified process-lifetime static storage for ${staticAccesses} recorded ${staticAccesses === 1 ? "access" : "accesses"}. ${missing}${barrierNote}` };
  }
  const matched = matchedLocalAccesses(trace, evidence);
  if (matched) return { ...result, status: "incomplete",
    reason: `Matched ${matched} local allocation/access continuation ${matched === 1 ? "candidate" : "candidates"}. Independent race analysis has not run; storage lifetimes and synchronization remain unqualified.${barrierNote}` };
  return { ...result, status: "incomplete", reason: `Independent race analysis has not run; recorded accesses lack qualified storage lifetimes and complete synchronization evidence.${barrierNote}` };
}
