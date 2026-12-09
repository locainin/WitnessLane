// Presents an independent race through its retained source operations
// Uses qualified storage and exact byte ranges without inferring identity
// Keeps raw event values in a separate disclosure

import { compilerSiteId } from "../../../core/capture/compiler-inventory";
import { accessLockContexts } from "../../../core/evidence/native-access-context";
import { addressRangeForObservation, type AddressSpan } from "../../../core/replay/evidence-query";
import type { NativeRecordingBundle } from "../../../core/recording/native";
import { qualifiedStaticStorage } from "../../../core/race/recorded/storage";
import type { NativeFinding } from "../../../core/review/check-registry";
import type { TraceEvent, ValidatedTrace } from "../../../core/trace";
import { traceIndex } from "../../../core/trace/indexing";
import { isWrappedHeapSite, isWrappedSite } from "../../../core/trace/site-id";
import { boundedText, element, formatHexAddress, threadNativeIdMap } from "../../display";
import { eventName } from "../../event-display";
import { recordedCallContext } from "../../recorded/call-context";
import { siteExcerpt } from "../../source/excerpt";
import { threadToken } from "../../visual-encoding";
import { createRaceConflictDiagram, type RaceAccessVisual } from "./conflict-diagram";
import { raceOrderView } from "./order";

interface RaceAccess { readonly event: TraceEvent; readonly label: string }
interface RaceModel {
  readonly title: string;
  readonly accesses: readonly RaceAccess[];
  readonly overlap: { readonly start: bigint; readonly end: bigint } | null;
}

type Storage = ReadonlyMap<string, string>;

function sharedRange(events: readonly TraceEvent[], expected: number): RaceModel["overlap"] {
  if (expected !== 2 || events.length !== 2 || events[0]!.threadId === events[1]!.threadId) return null;
  const first = addressRangeForObservation(events[0]!);
  const second = addressRangeForObservation(events[1]!);
  if (!first || !second) return null;
  const start = BigInt(first.start) > BigInt(second.start) ? BigInt(first.start) : BigInt(second.start);
  const end = BigInt(first.endExclusive) < BigInt(second.endExclusive) ? BigInt(first.endExclusive) : BigInt(second.endExclusive);
  return start < end ? { start, end } : null;
}

function compilerSite(evidence: NativeRecordingBundle | undefined, event: TraceEvent) {
  return evidence?.compilerInventory?.sites.find((site) => compilerSiteId(site) === event.siteId);
}

function qualifiedSymbol(events: readonly TraceEvent[], evidence: NativeRecordingBundle | undefined, storage: Storage): string | null {
  if (events.length !== 2) return null;
  // Matching raw addresses alone do not prove the same object identity
  const identity = storage.get(events[0]!.id);
  if (identity === undefined || storage.get(events[1]!.id) !== identity) return null;
  const site = compilerSite(evidence, events[0]!);
  return site && "storage" in site && site.storage ? site.storage.symbol : null;
}

function accessLabel(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined, event: TraceEvent): string {
  const index = traceIndex(trace);
  const site = index.sitesById.get(event.siteId ?? "");
  const context = recordedCallContext({ trace }, event);
  const executing = context?.executing?.name ?? compilerSite(evidence, event)?.functionName ?? "Recorded operation";
  const parent = context?.parent?.name ?? (context?.parentUnknown ? "Parent unavailable" : null);
  const operation = parent ? `${boundedText(parent, 512)} → ${boundedText(executing, 512)}` : boundedText(executing, 512);
  const location = site ? `${site.original ? "original" : "recorded"} line ${(site.original ?? site).range.startLine}` : "source unavailable";
  return `${eventName(event)} · ${operation} · ${location}`;
}

function raceSummary(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  finding: NativeFinding, storage?: Storage): { title: string; events: TraceEvent[]; overlap: RaceModel["overlap"] } {
  const index = traceIndex(trace);
  const events = finding.eventIds.flatMap((id) => {
    const event = index.eventsById.get(id);
    return event ? [event] : [];
  });
  const overlap = sharedRange(events, finding.eventIds.length);
  const symbol = overlap && qualifiedSymbol(events, evidence, storage ?? qualifiedStaticStorage(trace, evidence));
  const subject = symbol ? ` on ${boundedText(symbol, 512)}` : "";
  const bytes = overlap && overlap.end - overlap.start;
  const extent = bytes ? `${bytes} overlapping ${bytes === 1n ? "byte" : "bytes"}` : "overlap unavailable";
  return { title: `Data race${subject} · ${extent}`, overlap, events };
}

export function raceFindingModel(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  finding: NativeFinding, storage?: Storage): RaceModel {
  const { title, overlap, events } = raceSummary(trace, evidence, finding, storage);
  return { title, overlap, accesses: events.map((event) => ({ event, label: accessLabel(trace, evidence, event) })) };
}

function creatorThreadName(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined, nativeId: string): string | null {
  // A handoff identifies the creator thread, not its active caller
  const creates = evidence?.raceOrdering?.handoffs.filter((item) => item.kind === "create" && item.after.tid === nativeId) ?? [];
  if (creates.length !== 1 || creates[0]!.before.tid === trace.bundle.process.nativeId) return null;
  const parents = trace.bundle.threads.filter((thread) => thread.nativeId === creates[0]!.before.tid);
  if (parents.length !== 1) return null;
  const index = traceIndex(trace);
  const starts = (index.eventsByThread.get(parents[0]!.id) ?? []).filter((event) => event.kind === "threadstart");
  if (starts.length !== 1) return null;
  const site = index.sitesById.get(starts[0]!.siteId ?? "");
  return index.callablesById.get(site?.callableId ?? "")?.name ?? null;
}

function findingListAccess(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined, event: TraceEvent): string {
  const context = recordedCallContext({ trace }, event);
  const name = context?.parent?.name ?? context?.executing?.name ?? compilerSite(evidence, event)?.functionName ?? "Recorded operation";
  const nativeId = trace.bundle.threads.find((thread) => thread.id === event.threadId)?.nativeId ?? event.threadId;
  const creator = creatorThreadName(trace, evidence, nativeId);
  const origin = creator ? ` (creator ${boundedText(creator, 512)})` : "";
  const position = traceIndex(trace).eventPositions.get(event.id);
  return `${eventName(event)} ${boundedText(name, 512)}${origin} #${position}`;
}

export function raceFindingListTitle(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  finding: NativeFinding, storage?: Storage): string {
  const index = traceIndex(trace);
  const accesses = finding.eventIds.map((id) => {
    const event = index.eventsById.get(id);
    return event ? findingListAccess(trace, evidence, event) : `Event ${boundedText(id, 128)} unavailable`;
  });
  const title = raceSummary(trace, evidence, finding, storage).title;
  const qualification = finding.qualification === "process-unproved" ? " · process-unproved" : "";
  return `${accesses.length ? `${title} · ${accesses.join(" ↔ ")}` : title}${qualification}`;
}

interface EnrichedAccess {
  readonly visual: RaceAccessVisual;
  readonly event: TraceEvent;
  readonly holdsLock: boolean;
}

function lockComparisonSummary(items: readonly EnrichedAccess[]): string | undefined {
  if (items.length !== 2) return undefined;
  const [a, b] = items;
  if (!a || !b) return undefined;
  if (!a.holdsLock && !b.holdsLock) {
    return `Lock discipline: neither ${a.visual.shortThread} nor ${b.visual.shortThread} held a mutex during the conflicting access.`;
  }
  if (a.holdsLock !== b.holdsLock) {
    return `Asymmetric locking: ${a.visual.shortThread} (${a.visual.lockSummary.toLowerCase()}) vs ${b.visual.shortThread} (${b.visual.lockSummary.toLowerCase()}) — a single-sided lock does not provide mutual exclusion.`;
  }
  return `Disjoint locks: ${a.visual.shortThread} (${a.visual.lockSummary}) and ${b.visual.shortThread} (${b.visual.lockSummary}) did not share a common protecting mutex.`;
}

function buildVisuals(
  trace: ValidatedTrace,
  evidence: NativeRecordingBundle | undefined,
  events: readonly TraceEvent[],
  threadNativeIds: ReadonlyMap<string, string>,
  locksByEvent: ReadonlyMap<string, readonly { readonly lockId: string }[]> | null,
): EnrichedAccess[] {
  const index = traceIndex(trace);

  return events.map((event, idx) => {
    const site = index.sitesById.get(event.siteId ?? "");
    const compSite = compilerSite(evidence, event);
    const context = recordedCallContext({ trace }, event);
    const executing = context?.executing?.name ?? compSite?.functionName ?? "Recorded operation";
    const parent = context?.parent?.name ?? (context?.parentUnknown ? "Parent unavailable" : null);
    const callChain = parent ? `${boundedText(parent, 128)} → ${boundedText(executing, 128)}` : boundedText(executing, 128);
    const isWrap = isWrappedSite(site?.id);
    const sourceSpan = site ? (site.original ?? site) : null;
    const lineFull = isWrap
      ? `Runtime interposition (${site!.label})`
      : sourceSpan
        ? `${site!.original ? "Original" : "Recorded"} line ${sourceSpan.range.startLine}`
        : "Source unavailable";
    const excerpt = site && !isWrap ? siteExcerpt(trace.bundle, site) : "";
    const memory = event.memory;
    const range = addressRangeForObservation(event);
    const atomicity = memory ? `${memory.atomicity}${memory.order ? ` (${memory.order})` : ""}` : "non-atomic";
    const held = locksByEvent?.get(event.id);
    const holdsLock = Boolean(held && held.length > 0);
    const lockSummary = held === undefined
      ? "No lock recorded"
      : held.length === 0
        ? "No locks held"
        : `Holds ${held.map((lock) => `Lock #${lock.lockId}`).join(", ")}`;
    const tid = threadNativeIds.get(event.threadId) ?? event.threadId;
    const visual: RaceAccessVisual = {
      index: idx,
      shortThread: `T${idx + 1}`,
      tid: boundedText(tid, 25),
      threadClass: threadToken(trace, event.threadId).className,
      language: site?.language ?? null,
      isWrite: event.kind === "valuewrite",
      value: event.value !== null ? String(event.value) : null,
      widthBytes: memory?.widthBytes ?? null,
      startAddress: range ? BigInt(range.start) : null,
      endAddress: range ? BigInt(range.endExclusive) : null,
      callChain,
      lineFull,
      excerpt,
      atomicity,
      lockSummary,
    };
    return { visual, event, holdsLock };
  });
}

function buildHeaderBadge(visuals: readonly RaceAccessVisual[], overlap: RaceModel["overlap"], processUnproved: boolean): string {
  if (processUnproved) return "Diagnostic · process-unproved";
  const modes = visuals.slice(0, 2).map((item) => (item.isWrite ? "WRITE" : "READ")).join(" ↔ ");
  const addr = overlap ? formatHexAddress(overlap.start) : visuals[0]?.startAddress !== null && visuals[0]?.startAddress !== undefined
    ? formatHexAddress(visuals[0].startAddress)
    : null;
  const parts = [modes || "CONFLICT"];
  if (addr) parts.push(addr);
  return parts.join(" · ");
}

export function raceFindingView(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  finding: NativeFinding, select: (event: TraceEvent) => void, storage?: Storage,
  followRange?: (range: AddressSpan) => void): HTMLElement {
  const effectiveStorage = storage ?? qualifiedStaticStorage(trace, evidence);
  const { title, overlap, events } = raceSummary(trace, evidence, finding, effectiveStorage);
  const processUnproved = finding.qualification === "process-unproved";
  const threadNativeIds = threadNativeIdMap(trace);
  const locksByEvent = evidence?.rawChannels ? accessLockContexts(trace, evidence.rawChannels, evidence) : null;
  const enriched = buildVisuals(trace, evidence, events, threadNativeIds, locksByEvent);
  const visuals = enriched.map((item) => item.visual);

  const symbol = overlap && qualifiedSymbol(events, evidence, effectiveStorage);
  const isHeap = events.some((event) => {
    const comp = compilerSite(evidence, event);
    return isWrappedHeapSite(event.siteId) || comp?.kind === "heapaccess";
  });
  let minAddr: bigint | null = null;
  let maxEnd: bigint | null = null;
  for (const item of visuals) {
    if (item.startAddress !== null && (minAddr === null || item.startAddress < minAddr)) minAddr = item.startAddress;
    if (item.endAddress !== null && (maxEnd === null || item.endAddress > maxEnd)) maxEnd = item.endAddress;
  }
  const spanBytes = minAddr !== null && maxEnd !== null ? maxEnd - minAddr : null;
  const storageLabel = symbol
    ? boundedText(symbol, 28)
    : isHeap
      ? spanBytes ? `${spanBytes}-byte heap range` : "Heap range"
      : spanBytes ? `${spanBytes}-byte range` : "Shared memory";

  const panel = element("section");
  panel.className = "race-finding-view";
  panel.setAttribute("aria-label", processUnproved
    ? "Independent race diagnostic · process-unproved" : "Independent race finding");

  const header = element("div");
  header.className = "race-finding-header";
  const badge = element("span", buildHeaderBadge(visuals, overlap, processUnproved));
  badge.className = "mutex-finding-badge mutex-finding-badge-error";
  header.append(element("h2", `${title}${processUnproved ? " · process-unproved" : ""}`), badge);
  panel.append(
    header,
    element("p", processUnproved
      ? "Diagnostic only: process identity was not proved, so these recorded accesses do not establish an independent WitnessLane finding."
      : overlap
        ? "Two threads accessed overlapping memory with no happens-before order between them. Click either thread to inspect its source line."
        : "Supporting access details are incomplete."),
  );

  let diagramHandle: ReturnType<typeof createRaceConflictDiagram> | null = null;
  const activateSide = (idx: number) => {
    const target = enriched[idx];
    if (!target) return;
    diagramHandle?.setActive(idx);
    select(target.event);
  };

  if (visuals.length > 0) {
    const followSpan: AddressSpan | null = minAddr !== null && maxEnd !== null
      ? { start: minAddr.toString(), endExclusive: maxEnd.toString() }
      : null;
    diagramHandle = createRaceConflictDiagram({
      accesses: visuals,
      overlap,
      storageLabel,
      onSelect: activateSide,
      ...(followRange && followSpan ? { onFollowAddress: () => followRange(followSpan) } : {}),
    });
    panel.append(diagramHandle.figure);
  }

  if (events.length < finding.eventIds.length) {
    panel.append(element("p", "A supporting event is unavailable in the timeline."));
  }

  const ordering = element("details");
  ordering.append(
    element("summary", "Why unordered?"),
    raceOrderView(trace, evidence?.raceOrdering, finding, lockComparisonSummary(enriched)),
  );
  const details = element("details");
  details.append(element("summary", "Details"));
  for (const event of events) {
    const tid = threadNativeIds.get(event.threadId) ?? event.threadId;
    const memory = event.memory;
    const address = memory ? ` · Address ${formatHexAddress(memory.address)} · ${memory.widthBytes} bytes` : " · Address unavailable";
    const atomicity = memory ? ` · ${memory.atomicity}${memory.order ? ` (${memory.order})` : ""}` : "";
    const value = event.value === null ? "Observed value unavailable" : `Observed value ${event.value}`;
    const held = locksByEvent?.get(event.id);
    const locks = held === undefined ? ""
      : held.length === 0 ? " · Held locks: none"
      : ` · Held locks: ${held.map((lock) => `Lock ${lock.lockId}`).join(", ")}`;
    details.append(element("p", `Thread ${boundedText(tid, 25)} · ${eventName(event)}${address}${atomicity} · ${value}${locks}`));
  }
  panel.append(ordering, details);
  return panel;
}
