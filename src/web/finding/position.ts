// Orders replay findings and identifies their event or journal context
// Requires the shared observation stream and exact journal identity

import { journalReplayOrders } from "../../core/evidence/native-access-context";
import type { NativeRecordingBundle } from "../../core/recording/native";
import { decodeNativeChannel } from "../../core/journal/records";
import type { NativeFinding } from "../../core/review/check-registry";
import type { RecordedFinding } from "../../core/review/recording";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";

export type FindingTarget = (
  | { kind: "report"; index: number; cycleIndex?: number }
  | { kind: "event"; position: number }
  | { kind: "native"; position?: number; finding: NativeFinding }
  | { kind: "retained"; index: number }) & { qualification?: "process-unproved" };

export function recordedTargets(trace: ValidatedTrace, findings: readonly RecordedFinding[]): FindingTarget[] {
  const index = traceIndex(trace);
  // A detector report already represents any native finding linked to it
  const reports = new Set(findings.flatMap((finding) => finding.kind === "detector" ? [finding.reportId] : []));
  const targets: FindingTarget[] = [];
  for (const finding of findings) {
    const qualification = "qualification" in finding && finding.qualification ? { qualification: finding.qualification } : {};
    if (finding.kind === "detector") targets.push({ kind: "report", index: finding.index,
      ...(finding.cycleIndex !== undefined ? { cycleIndex: finding.cycleIndex } : {}), ...qualification });
    else if (finding.kind === "retained-check") targets.push({ kind: "retained", index: finding.index, ...qualification });
    else if (finding.kind === "check") {
      const position = index.eventPositions.get(finding.eventId);
      if (position !== undefined) targets.push({ kind: "event", position, ...qualification });
    } else if (finding.kind === "native" && !(finding.reportId && reports.has(finding.reportId))) {
      const anchor = nativeFindingAnchor(trace, finding);
      const position = anchor ? index.eventPositions.get(anchor.id) : undefined;
      targets.push({ kind: "native", finding, ...qualification, ...(position !== undefined ? { position } : {}) });
    }
  }
  // Keep report and unpositioned ties in their original review order
  return targets.sort((a, b) => findingOrder(a) - findingOrder(b));
}

export function sameFinding(left: FindingTarget, right: FindingTarget): boolean {
  // A missing report cycle selects the first cycle
  if (left.kind === "report" && right.kind === "report") return left.index === right.index &&
    (left.cycleIndex ?? 0) === (right.cycleIndex ?? 0);
  if (left.kind === "retained" && right.kind === "retained") return left.index === right.index;
  if (left.kind === "event" && right.kind === "event") return left.position === right.position;
  return left.kind === "native" && right.kind === "native" && left.finding.id === right.finding.id &&
    left.finding.checkId === right.finding.checkId;
}

export function findingOrder(target: FindingTarget): number {
  if (target.kind === "report") return 0;
  return "position" in target ? target.position ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
}

export function nativeFindingAnchor(trace: ValidatedTrace, finding: NativeFinding): TraceEvent | undefined {
  const index = traceIndex(trace);
  // Supporting operations can appear later than the attempt in replay order
  if (finding.detail?.kind === "allocation") {
    const attempt = finding.detail.attemptEventId;
    return finding.eventIds.includes(attempt) ? index.eventsById.get(attempt) : undefined;
  }
  let anchor: TraceEvent | undefined;
  let position = -1;
  for (const id of finding.eventIds) {
    const candidate = index.eventPositions.get(id);
    if (candidate === undefined || candidate <= position) continue;
    anchor = index.eventsById.get(id);
    position = candidate;
  }
  return anchor;
}

export interface JournalFindingContext {
  readonly position: number;
  readonly tid: string;
  readonly relation: "before" | "after";
}

export function journalFindingContexts(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  findings: readonly NativeFinding[]): ReadonlyMap<string, JournalFindingContext> {
  const result = new Map<string, JournalFindingContext>();
  const channels = evidence?.rawChannels;
  if (!evidence || !channels || !findings.length ||
      evidence.timeline.runId !== trace.bundle.runId || evidence.timeline.process.nativeId !== trace.bundle.process.nativeId ||
      evidence.timeline.instrumentation.siteMapHash !== trace.bundle.instrumentation.siteMapHash) return result;
  const journal = decodeNativeChannel(channels.native, new Set(trace.bundle.siteMap.map((site) => site.id)));
  if (journal.status === "invalid") return result;
  const orders = journalReplayOrders(trace, channels, journal.records);
  if (!orders) return result;
  const records = new Map(journal.records.filter((item) => "lockId" in item)
    .map((item) => [`${item.tid}:${item.seq}`, item]));
  const locks = new Map<string, Extract<(typeof journal.records)[number], { kind: "lock-created" }>>();
  const invalidLocks = new Set<string>();
  for (const item of journal.records) {
    if (!("lockId" in item)) continue;
    const created = locks.get(item.lockId);
    if (item.kind === "lock-created") {
      if (created || item.status !== "0") invalidLocks.add(item.lockId);
      else locks.set(item.lockId, item);
    } else if (!created || created.address !== item.address || created.size !== item.size) invalidLocks.add(item.lockId);
  }
  const threads = new Map(trace.bundle.threads.map((item) => [item.nativeId, item.id]));
  const index = traceIndex(trace);
  for (const finding of findings) {
    const detail = finding.detail;
    if (finding.checkId !== "invalid-mutex-operation" || detail?.kind !== "mutex" || !detail.sequence) continue;
    const record = records.get(`${detail.tid}:${detail.sequence}`);
    const created = locks.get(detail.instance);
    const threadId = threads.get(detail.tid);
    if (!record || !("lockId" in record) || record.pid !== trace.bundle.process.nativeId || record.site !== detail.operationSite ||
        record.lockId !== detail.instance || record.address !== detail.address || record.status !== detail.statusCode ||
        !record.observationOrder || !threadId || !created || invalidLocks.has(detail.instance) ||
        created.site !== detail.creationSite || created.mode !== detail.mode) continue;
    const order = BigInt(record.observationOrder);
    const events = index.eventsByThread.get(threadId) ?? [];
    let lower = 0;
    let upper = events.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      const current = orders.get(events[middle]!.id);
      if (current === undefined) { lower = -1; break; }
      if (current <= order) lower = middle + 1;
      else upper = middle;
    }
    if (lower < 0) continue;
    const event = events[lower] ?? events[lower - 1];
    const position = event && index.eventPositions.get(event.id);
    if (!event || position === undefined) continue;
    result.set(finding.id, { position, tid: detail.tid, relation: lower < events.length ? "after" : "before" });
  }
  return result;
}
