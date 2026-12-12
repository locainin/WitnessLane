// Projects replay and detector evidence into focused scenes
// Builds resource, race and supported wait representations
// Keeps scene labels tied to the supplied evidence

import type { nativeHistory } from "../../core/journal/history";
import { addressRangeForObservation, raceNeighborhood, type AddressSpan } from "../../core/replay/evidence-query";
import type { NativeWaitCycle } from "../../core/wait/native/analysis";
import type { ReplayState } from "../../core/replay";
import { matchesFocus, type Focus } from "../../core/replay/focus";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { isMemoryAccess } from "../../core/trace/memory-access";
import { traceIndex } from "../../core/trace/indexing";
import type { DetectorReport } from "../../core/recording/native";
import { isPredicateCheck, predicateValue, recentMemoryAccesses } from "../history/check";
import { compactDetectorFrames } from "../finding/detector/format";
import { eventLanes, laneOmissions } from "./lanes";
import type { AllocationRange } from "./allocation-range";
import { memoryRangePicture } from "./memory-range";
import { eventName } from "../event-display";
import { threadToken } from "../visual-encoding";
import { accessSummary } from "../atomic-display";
import { boundedText, formatHexAddress } from "../display";

export interface ReportStep {
  report: DetectorReport;
  cycle?: NativeWaitCycle;
  openAccess?: (index: number) => void;
  step: number;
}

type NativeOperationRole = "allocate" | "release" | "complete" | "violation";

interface Lane {
  thread: string;
  source: string;
  operations: (string | {
    label: string;
    functionName: string;
    location: string;
    select: () => void;
    current?: boolean;
    eventId?: string;
    step?: { role: NativeOperationRole; title: string; number: number };
    language?: "c" | "rust";
    excerpt?: string;
  })[];
  direction: "read" | "write" | "atomic" | "wait" | "context";
  active: boolean;
  color?: string;
  transfer?: string;
  ownerThread?: string;
  select?: () => void;
  selectLabel?: string;
  scopeEvents?: { label: string; functionName: string; location: string; select: () => void; eventId: string }[];
  omittedScopeEvents?: number;
}

export interface Picture {
  title: string;
  scene?: "native";
  allocation?: AllocationRange;
  lanes: Lane[];
  object: string;
  address?: string;
  value: string;
  note: string;
  emphasis?: boolean;
  finding?: boolean;
  focusInstanceId?: string;
  followRange?: AddressSpan;
  replayPosition?: { readonly trace: ValidatedTrace; readonly cursor: number };
  relatedObjects?: { object: string; address: string; value: string; note: string; select: () => void }[];
}

export function racePicture(report: Extract<DetectorReport, { kind: "data-race" }>, step: number, openAccess?: (index: number) => void): Picture {
  const { overlap } = raceNeighborhood(report);
  // Assign distinct report-local colors before reusing any detector hue
  const threads = [...new Set(report.accesses.map((access) => access.threadId).filter((id) => id !== null))];
  const lanes = report.accesses.map((access, i): Lane => {
    const frames = compactDetectorFrames(access.frames);
    const frame = frames[0];
    // A mapped caller does not locate the reported access itself
    const source = frames.find((item) => item.sourceId !== null && item.range !== null);
    const location = frame?.sourceId === "rust" ? "Rust" : frame?.sourceId === "c" ? "C" : "";
    return { thread: access.threadId === null ? "Detector thread unknown" : `Detector ${boundedText(access.threadId, 36)}`,
      source: [location, frame?.function].filter(Boolean).join(" · "),
      operations: [`${access.atomic ? "ATOMIC" : "NON-ATOMIC"} ${access.mode === "read" ? "READ" : "WRITE"} · ${access.size} B`],
      color: access.threadId === null ? "detector-thread-unknown" : `detector-thread-${threads.indexOf(access.threadId) % 6}`,
      direction: "context", active: i === step, ...(openAccess && source ? { select: () => openAccess(i),
        ...(source !== frame ? { selectLabel: "Caller source" } : {}) } : {}) };
  });
  return { title: "Reported data race", lanes, object: overlap ? `${BigInt(overlap.endExclusive) - BigInt(overlap.start)} shared bytes` : "Reported memory",
    value: overlap?.start ?? "", note: "Reported accesses · values, timing and read source unavailable · Detector thread colors are separate from native threads", emphasis: step === lanes.length, finding: true };
}

export function waitPicture(cycle: NativeWaitCycle, step: number): Picture {
  const edges = cycle.edges;
  const end = step >= edges.length;
  const start = end ? 0 : Math.max(0, step - 3);
  const current = end ? null : edges[step]!;
  return { title: "Observed wait cycle", lanes: edges.slice(start, start + 4).map((e, i) => ({
    thread: `Thread ${e.waiterTid}`, source: e.mode,
    operations: e.mode === "thread-join"
      ? [`Joins thread ${e.ownerTid}`, `Waiting for thread ${e.ownerTid} to exit`]
      : [`Requests lock ${e.lockId}`, `Held by thread ${e.ownerTid}`],
    ownerThread: `Thread ${e.ownerTid}`, direction: "wait", active: end || start + i === step })),
    object: end ? "Circular wait" : current!.mode === "thread-join" ? `Thread join · T${current!.ownerTid}` : `Lock ${current!.lockId}`,
    value: end ? `${edges.length} waiting ${edges.length === 1 ? "thread" : "threads"}`
      : current!.mode === "thread-join" ? `Target · ${current!.ownerTid}` : `Owner · ${current!.ownerTid}`,
    note: ["Frozen supervisor snapshot · request and ownership evidence",
      edges.length > 4 ? `${edges.length - 4} dependencies hidden from this view` : ""].filter(Boolean).join(" · "), emphasis: end, finding: true };
}


const scopeOnlyCache = new WeakMap<ValidatedTrace, boolean>();

function scopeOnly(trace: ValidatedTrace): boolean {
  const existing = scopeOnlyCache.get(trace);
  if (existing !== undefined) return existing;
  const result = trace.orderedEvents.every((event) =>
    ["threadstart", "threadend", "scopeenter", "scopeexit", "scopeabort", "status", "captureend"].includes(event.kind));
  scopeOnlyCache.set(trace, result);
  return result;
}

function scopePicture(state: ReplayState, select: (event: TraceEvent) => void): Picture {
  const index = traceIndex(state.trace);
  const scopes = state.events.filter((event) => ["scopeenter", "scopeexit", "scopeabort"].includes(event.kind));
  const lanes = state.threads.slice(0, 4).map((thread): Lane => {
    const token = threadToken(state.trace, thread.id);
    const active = thread.context.map((callId) => {
      const call = index.callsById.get(callId);
      return index.callablesById.get(call?.callableId ?? "")?.name ?? "unknown";
    });
    const events = scopes.filter((event) => event.threadId === thread.id);
    const shown = events.slice(-8);
    const latest = events.at(-1);
    const recentSite = index.sitesById.get(latest?.siteId ?? "");
    const recentName = index.callablesById.get(recentSite?.callableId ?? "")?.name ?? recentSite?.label;
    return {
      thread: token.label,
      color: token.className,
      source: `Native thread ${state.trace.bundle.threads.find((item) => item.id === thread.id)?.nativeId ?? "unknown"}`,
      operations: [`Active: ${active.length ? `${thread.contextUncertain ? "partial · " : ""}${active.join(" → ")}` : thread.contextUncertain ? "unknown after missing evidence" : "none"}`,
        `Recent: ${recentName ?? "no recorded call"}`],
      scopeEvents: shown.map((event) => {
        const site = index.sitesById.get(event.siteId ?? "");
        const name = index.callablesById.get(site?.callableId ?? "")?.name ?? site?.label ?? "Unknown call";
        return { eventId: event.id, label: eventName(event), functionName: name,
          location: site ? `line ${(site.original ?? site).range.startLine}` : "source unavailable", select: () => select(event) };
      }),
      omittedScopeEvents: events.length - shown.length,
      direction: "context",
      active: latest?.id === state.events.at(-1)?.id,
    };
  });
  return { title: "Recorded call context", lanes, object: "No recorded memory accesses", value: "",
    note: [`Recent calls through event ${state.cursor}`, state.threads.length > lanes.length
      ? `${state.threads.length - lanes.length} threads hidden from this view` : ""].filter(Boolean).join(" · ") };
}

export function eventPicture(state: ReplayState, select: (event: TraceEvent) => void, focus: Focus | null = null,
  range?: AddressSpan): Picture {
  if (!state.evidenceQualified) {
    const event = state.events.at(-1);
    const token = event && threadToken(state.trace, event.threadId);
    // Keep the retained event selectable without drawing unproved relationships
    return { title: "Diagnostic replay", lanes: event && token ? [{ thread: token.label, color: token.className,
      source: "Unverified retained event", operations: [{ label: `${eventName(event)}${event.value === null ? "" : ` · retained value ${event.value}`}`,
        functionName: "", location: "", select: () => select(event), eventId: event.id, current: true }],
      direction: "context", active: true }] : [], object: "Unverified event", value: "",
      note: "Process coverage is unproved; retained records do not establish a result or causal relationship." };
  }
  if (range) return memoryRangePicture(state, select, range);
  if (!focus && state.cursor > 0 && scopeOnly(state.trace)) return scopePicture(state, select);
  const last = state.events.at(-1);
  if (!focus && last?.memory && last.resourceInstanceId === null) {
    const observed = addressRangeForObservation(last);
    if (observed) return { ...memoryRangePicture(state, select, observed), title: "Recorded memory access", followRange: observed };
  }
  const index = traceIndex(state.trace);
  const subject = focus ?? (last?.kind === "pointervalue" && last.siteId ? { kind: "pointer" as const, siteId: last.siteId } : null);
  const subjectInstance = subject?.kind === "instance" || subject?.kind === "resource" ? subject.instanceId : null;
  const subjectResource = subject?.kind === "resource" ? index.resourcesById.get(subject.resourceId)
    : subject?.kind === "instance" ? index.resourcesById.get(index.instancesById.get(subject.instanceId)!.resourceId) : undefined;
  const pointerSite = subject?.kind === "pointer" ? index.sitesById.get(subject.siteId) : undefined;
  const callFocus = subject?.kind === "callable" || subject?.kind === "call";
  const call = subject?.kind === "call" ? index.callsById.get(subject.callId) : undefined;
  const callableId = subject?.kind === "callable" ? subject.callableId : call?.callableId;
  const callable = callableId && index.callablesById.get(callableId);
  const selection = subject?.kind === "call" ? `Call ${subject.callId} and descendants`
    : subject?.kind === "callable" ? subject.callId ? `Invocation ${subject.callId}` : "All invocations" : "";
  const subjectName = callable ? `${callable.name || callable.id} · ${selection}`
    : pointerSite ? `Pointer · ${pointerSite.label}` : subjectResource?.name || subjectResource?.id;
  if (!last) return { title: "Recorded interactions", lanes: [], object: subjectName ?? "No observation yet",
    value: subjectName ? "No observation yet" : "", note: "Next advances to the first recorded event." };
  const latestAccess = state.observations.findLast(isMemoryAccess);
  const unboundCheck = !subject && last.kind === "check" && last.resourceInstanceId === null;
  const recent = unboundCheck ? recentMemoryAccesses(state, last) : [];
  // Nearby accesses do not identify the object checked by an unbound event
  const instanceId = subject ? subjectInstance : unboundCheck ? null : last.resourceInstanceId ?? latestAccess?.resourceInstanceId;
  const instance = instanceId && index.instancesById.get(instanceId);
  const resource = instance && index.resourcesById.get(instance.resourceId);
  const events: TraceEvent[] = [];
  let observed: TraceEvent | undefined;
  if (unboundCheck) {
    events.push(...recent, last);
  } else {
    // Only this cursor prefix supplies values. Group only accesses to a recorded instance
    for (let i = state.events.length - 1; i >= 0; i--) {
      const e = state.events[i]!;
      const observation = isMemoryAccess(e) || e.kind === "pointervalue";
      const callEvent = callFocus && ["scopeenter", "scopeexit", "scopeabort"].includes(e.kind);
      const access = subject ? matchesFocus(index, subject, e) && (observation || e.kind === "check" || callEvent)
        : instanceId != null && e.resourceInstanceId === instanceId && isMemoryAccess(e);
      if (access && observation && !observed) observed = e;
      if (subject ? !access : instanceId && !access && e !== last) continue;
      events.push(e);
    }
    events.reverse();
  }
  const check = last.kind === "check" && (!subject || matchesFocus(index, subject, last));
  const site = index.sitesById.get(last.siteId ?? "");
  const predicate = check && isPredicateCheck(state.trace.bundle, site);
  const mapped = site && (site.original ?? site);
  const checkSource = check && mapped && state.trace.bundle.sources.find(x => x.id === mapped.sourceId)?.text.slice(mapped.range.start, mapped.range.end).trim();
  const checkResult = predicate ? `Predicate ${predicateValue(last.value ?? "unknown")}`
    : `Observed ${last.value ?? "unknown"} · expected ${last.expected ?? "unknown"}`;
  const observedInstance = observed?.resourceInstanceId && index.instancesById.get(observed.resourceInstanceId);
  const observedTarget = observedInstance && index.resourcesById.get(observedInstance.resourceId);
  const targetNote = observedTarget ? `Observed object · ${observedTarget.name || observedTarget.id}` : "Target unresolved";
  const followRange = observed && !callFocus && addressRangeForObservation(observed);
  const lanes = eventLanes(state, events, select, op => !!instance && op.resourceInstanceId === instance.id, unboundCheck || callFocus);
  const note = check ? [unboundCheck && "Recent recorded accesses · check association unknown", checkResult, checkSource && checkSource.slice(0, 180)].filter(Boolean).join(" · ")
    : observed && (pointerSite || (subject?.kind === "resource" && subject.instanceId === null)) ? targetNote
    : "Observed event order";
  return { title: check ? last.passed === false ? "Recorded check failed" : last.passed === true ? "Recorded check passed" : "Recorded check" : "Recorded interactions",
    lanes,
    ...(instance ? { focusInstanceId: instance.id } : {}),
    ...(followRange ? { followRange } : {}),
    object: subjectName ?? (resource ? resource.name : instanceId ?? (check ? "Program check" : latestAccess === last ? "Access target unresolved" : "Recorded operation")),
    value: observed?.kind === "pointervalue" ? `Pointer · ${observed.value === null ? "unknown" : formatHexAddress(observed.value)}`
      : observed ? accessSummary(observed) : subject ? callFocus && events.length ? "No recorded memory observations" : "No observation yet" : site?.label ?? "",
    note: [note, events.some((event) => event.kind === "valueread") && events.some((event) => event.kind === "valuewrite")
      ? "Replay order does not identify which write a read observed" : "", laneOmissions(events, lanes)].filter(Boolean).join(" · "),
    finding: check && last.passed === false, emphasis: check };
}

export function cutoffPictures(history: ReturnType<typeof nativeHistory>): Picture[] {
  if (!history) return [];
  const total = history.joins.filter(join => join.status === "pending").length + history.pendingLocks.length;
  const lanes: Lane[] = [];
  for (const join of history.joins.filter(j => j.status === "pending").slice(0, 16)) {
    lanes.push({ thread: `Thread ${join.threadId}`, source: "Pending join", operations: ["Join requested",
      join.targetThreadId ? `Target · ${join.targetThreadId}` : "Target unresolved"], direction: "wait", active: false });
  }
  for (const lock of history.pendingLocks.slice(0, 16)) {
    lanes.push({ thread: `Thread ${lock.threadId}`, source: lock.mode, operations: [`Requests lock ${lock.lockId}`,
      lock.owner ? `Last holder · ${lock.owner.threadId}` : "Holder unresolved"], direction: "wait", active: false });
  }
  return lanes.map((lane, i) => {
    const start = Math.max(0, i - 3);
    return { title: "Pending at capture cutoff", lanes: lanes.slice(start, start + 4).map((item, j) => ({ ...item, active: start + j === i })),
      object: lane.source === "Pending join" ? "Join outstanding" : "Lock request outstanding", value: "Deadline reached",
      note: ["Journal observations · current blocking and cycle unresolved",
        total > 4 ? `${total - 4} pending requests hidden from this view` : ""].filter(Boolean).join(" · ") };
  });
}
