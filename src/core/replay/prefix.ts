// Reconstructs prefix execution state and observed call/crossing evidence
// Kept separate from replay filters so trace indexing never forms an import cycle

import type { TraceBundle, TraceEvent, ValidatedTrace } from "../trace";
import { assessLocalWitnessAuthority, processBoundaryCoverageGap } from "../coverage/process-boundary";
import { replayQualificationCacheInputs, type ReplayQualificationInputs } from "./qualification-cache";

export interface ReplayThread { id: string; context: string[]; contextUncertain: boolean; started: boolean; ended: boolean }
interface ReplayScope {
  id: string;
  threadId: string;
  enterEventId: string | null;
  endEventId: string | null;
  status: "active" | "returned" | "aborted" | "incomplete";
}
interface CheckFinding { eventId: string; actual: string | null; expected: string | null; qualification?: "process-unproved" }
export interface ReplayState {
  trace: ValidatedTrace;
  evidenceQualified: boolean;
  cursor: number;
  events: TraceEvent[];
  threads: ReplayThread[];
  scopes: ReplayScope[];
  observations: TraceEvent[];
  findings: CheckFinding[];
  completeness: "complete" | "incomplete";
}
export interface Crossing { cursor: number; eventId: string; from: "c" | "rust"; to: "c" | "rust"; kind: "entry" | "return" }

interface CallEvidence {
  parents: ReadonlyMap<string, string>;
  entries: ReadonlyMap<string, number>;
  returns: ReadonlySet<string>;
  crossings: readonly Crossing[];
}

interface PrefixModel {
  trace: ValidatedTrace;
  evidenceQualified: boolean;
  threads: Map<string, ReplayThread>;
  scopes: Map<string, ReplayScope>;
  calls: ReadonlyMap<string, TraceBundle["calls"][number]>;
  sequences: Map<string, bigint>;
  coverage: ReadonlySet<TraceEvent["kind"]>;
  observations: TraceEvent[];
  findings: CheckFinding[];
  completeness: "complete" | "incomplete";
}

const OBSERVATION_KINDS = new Set<TraceEvent["kind"]>([
  "valueread", "valuewrite", "atomiccompareexchange", "atomicrmw", "pointervalue", "check",
]);

const qualifiedEvidence = new WeakMap<ValidatedTrace, ReplayQualificationInputs & { qualified: boolean }>();
const bundleLookups = new WeakMap<TraceBundle, {
  readonly calls: ReadonlyMap<string, TraceBundle["calls"][number]>;
  readonly coverage: ReadonlySet<TraceEvent["kind"]>;
}>();
const lastReplayCache = new WeakMap<ValidatedTrace, {
  readonly cursor: number;
  readonly evidenceQualified: boolean;
  readonly model: PrefixModel;
  readonly state: ReplayState;
}>();

function lookupTables(bundle: TraceBundle) {
  if (Object.isFrozen(bundle)) {
    const cached = bundleLookups.get(bundle);
    if (cached) return cached;
  }
  const tables = {
    calls: new Map(bundle.calls.map((call) => [call.id, call])),
    coverage: new Set(bundle.coverage.eventKinds),
  };
  if (Object.isFrozen(bundle)) bundleLookups.set(bundle, tables);
  return tables;
}

export function replayEvidenceQualified(trace: ValidatedTrace): boolean {
  const cached = qualifiedEvidence.get(trace);
  const inputs = replayQualificationCacheInputs(trace, cached);
  if (cached && inputs === cached) return cached.qualified;
  const qualified = !processBoundaryCoverageGap(inputs.evidence, trace) ||
    assessLocalWitnessAuthority(inputs.evidence, trace).qualified;
  // Only immutable validated snapshots can safely reuse the qualification decision
  if (inputs.cacheable) {
    qualifiedEvidence.set(trace, { ...inputs, qualified });
  }
  return qualified;
}

function prefixModel(trace: ValidatedTrace): PrefixModel {
  const { calls, coverage } = lookupTables(trace.bundle);
  return {
    trace,
    evidenceQualified: replayEvidenceQualified(trace),
    threads: new Map(),
    scopes: new Map(),
    calls,
    coverage,
    sequences: new Map(),
    observations: [],
    findings: [],
    completeness: trace.hasRepresentedEvidenceLoss ? "incomplete" : "complete",
  };
}

function loseContext(model: PrefixModel, thread: ReplayThread, start: number): void {
  for (const id of thread.context.slice(start)) model.scopes.get(id)!.status = "incomplete";
  thread.context.length = start;
  thread.contextUncertain = true;
  model.completeness = "incomplete";
}

function finishThread(model: PrefixModel, thread: ReplayThread): void {
  thread.ended = true;
  if (thread.context.length > 0) loseContext(model, thread, 0);
  thread.contextUncertain = false;
}

function advanceThread(model: PrefixModel, event: TraceEvent): ReplayThread {
  const missingStart = !model.threads.has(event.threadId) && model.coverage.has("threadstart") && event.kind !== "threadstart";
  if (missingStart) model.completeness = "incomplete";
  const thread = model.threads.get(event.threadId) ?? { id: event.threadId, context: [], contextUncertain: missingStart, started: false, ended: false };
  model.threads.set(event.threadId, thread);
  const sequence = BigInt(event.sequence);
  const previous = model.sequences.get(event.threadId);
  if (previous !== undefined ? sequence !== previous + 1n : model.trace.bundle.coverage.sequenceOrigin === 1 && sequence !== 1n) {
    // A missing event can have ended or replaced any open scope on this thread
    loseContext(model, thread, 0);
  }
  model.sequences.set(event.threadId, sequence);
  if (event.scopeContext) loseContext(model, thread, 0);
  if (event.kind === "threadstart") thread.started = true;
  if (event.kind === "threadend") finishThread(model, thread);
  return thread;
}

function enterScope(model: PrefixModel, thread: ReplayThread, scope: ReplayScope, event: TraceEvent): void {
  // A missing parent makes the surviving call context uncertain
  const call = model.calls.get(scope.id)!;
  if (call.parentId !== (thread.context.at(-1) ?? null)) loseContext(model, thread, 0);
  if (call.parentKnown === false) thread.contextUncertain = true;
  else if (call.parentId === null) thread.contextUncertain = false;
  scope.enterEventId = event.id;
  thread.context.push(scope.id);
}

function exitScope(model: PrefixModel, thread: ReplayThread, scope: ReplayScope, event: TraceEvent): void {
  scope.endEventId = event.id;
  // A later end event cannot repair an earlier gap in the call context
  if (scope.status !== "incomplete") scope.status = event.kind === "scopeexit" ? "returned" : "aborted";
  const index = thread.context.lastIndexOf(scope.id);
  if (index < 0) {
    loseContext(model, thread, 0);
    return;
  }
  if (index !== thread.context.length - 1) loseContext(model, thread, index + 1);
  thread.context.length = index;
}

function advanceScope(model: PrefixModel, thread: ReplayThread, event: TraceEvent): void {
  if (event.callId === null) return;
  const scope = model.scopes.get(event.callId) ?? { id: event.callId, threadId: event.threadId, enterEventId: null, endEventId: null, status: "active" as const };
  model.scopes.set(event.callId, scope);
  if (event.kind === "scopeenter") enterScope(model, thread, scope, event);
  if (event.kind === "scopeexit" || event.kind === "scopeabort") exitScope(model, thread, scope, event);
  if (event.kind !== "scopeenter" && event.kind !== "scopeexit" && event.kind !== "scopeabort" && thread.context.at(-1) !== event.callId) {
    // An event in an unentered call cannot establish the active stack
    loseContext(model, thread, 0);
  }
}

function recordObservations(model: PrefixModel, event: TraceEvent): void {
  if (OBSERVATION_KINDS.has(event.kind)) model.observations.push(event);
  // A failed check is an observation supplied by the recording, not a detector
  if (event.kind === "check" && event.passed === false) model.findings.push({ eventId: event.id, actual: event.value, expected: event.expected,
    ...(model.evidenceQualified ? {} : { qualification: "process-unproved" }) });
}

function advancePrefix(model: PrefixModel, event: TraceEvent): void {
  const thread = advanceThread(model, event);
  advanceScope(model, thread, event);
  recordObservations(model, event);
}

function callLanguages(bundle: TraceBundle): Map<string, "c" | "rust"> {
  const callableLanguages = new Map(bundle.callables.map((callable) => [callable.id, callable.language]));
  return new Map(bundle.calls.map((call) => [call.id, callableLanguages.get(call.callableId)!]));
}

function observedCaller(model: PrefixModel, event: TraceEvent): string | null {
  if (event.callId === null) return null;
  const call = model.calls.get(event.callId)!;
  const context = model.threads.get(event.threadId)?.context ?? [];
  if (event.kind === "scopeenter" && context.at(-1) === call.parentId) return call.parentId;
  if (event.kind === "scopeexit" && context.at(-1) === call.id && context.at(-2) === call.parentId) return call.parentId;
  return null;
}

function observedCrossing(event: TraceEvent, caller: string | null, languages: Map<string, "c" | "rust">, cursor: number): Crossing | null {
  if (caller === null || event.callId === null) return null;
  const parentLanguage = languages.get(caller)!;
  const childLanguage = languages.get(event.callId)!;
  if (parentLanguage === childLanguage) return null;
  const entry = event.kind === "scopeenter";
  return { cursor, eventId: event.id, from: entry ? parentLanguage : childLanguage, to: entry ? childLanguage : parentLanguage, kind: entry ? "entry" : "return" };
}

const callEvidenceCache = new WeakMap<ValidatedTrace, CallEvidence>();

export function observedCallEvidence(trace: ValidatedTrace): CallEvidence {
  const cached = callEvidenceCache.get(trace);
  if (cached) return cached;
  const model = prefixModel(trace);
  const parents = new Map<string, string>();
  const entries = new Map<string, number>();
  const returns = new Set<string>();
  const crossings: Crossing[] = [];
  const languages = callLanguages(trace.bundle);
  for (const [position, event] of trace.orderedEvents.entries()) {
    const thread = advanceThread(model, event);
    // A declared parent is evidence only while its recorded scope is active
    const caller = observedCaller(model, event);
    if (event.kind === "scopeenter" && event.callId !== null && caller !== null) {
      parents.set(event.callId, caller);
      entries.set(event.callId, position + 1);
    }
    // A return edge needs the child and parent to be active together
    if (event.kind === "scopeexit" && caller !== null) returns.add(event.id);
    const crossing = observedCrossing(event, caller, languages, position + 1);
    if (crossing) crossings.push(Object.freeze(crossing));
    advanceScope(model, thread, event);
    recordObservations(model, event);
  }
  const evidence = Object.freeze({ parents, entries, returns, crossings: Object.freeze(crossings) });
  callEvidenceCache.set(trace, evidence);
  return evidence;
}

function snapshotPrefix(model: PrefixModel, cursor: number, events: TraceEvent[]): ReplayState {
  const atEnd = cursor === model.trace.orderedEvents.length;
  let completeness = model.completeness;
  const threads = [...model.threads.values()].map((thread) => {
    const context = [...thread.context];
    Object.freeze(context);
    return Object.freeze({ ...thread, context });
  });
  if (atEnd && model.coverage.has("threadend") && threads.some((thread) => !thread.ended)) completeness = "incomplete";
  const scopes = [...model.scopes.values()].map((scope) => {
    if (scope.enterEventId === null || (atEnd && scope.endEventId === null)) {
      completeness = "incomplete";
      return Object.freeze({ ...scope, status: "incomplete" as const });
    }
    return Object.freeze({ ...scope });
  });
  const observations = [...model.observations];
  const findings = [...model.findings];
  Object.freeze(events);
  Object.freeze(threads);
  Object.freeze(scopes);
  Object.freeze(observations);
  Object.freeze(findings);
  return Object.freeze({ trace: model.trace, evidenceQualified: model.evidenceQualified, cursor,
    events, threads, scopes, observations, findings, completeness });
}

export function replay(trace: ValidatedTrace, cursor: number): ReplayState {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > trace.orderedEvents.length) throw new RangeError("Replay cursor is outside the recording");
  const cacheable = Object.isFrozen(trace) && Object.isFrozen(trace.orderedEvents) && Object.isFrozen(trace.bundle);
  const qualified = replayEvidenceQualified(trace);
  if (cacheable) {
    const cached = lastReplayCache.get(trace);
    if (cached && cached.evidenceQualified === qualified) {
      if (cached.cursor === cursor) return cached.state;
      if (cached.cursor < cursor) {
        const events = trace.orderedEvents.slice(0, cursor);
        for (let index = cached.cursor; index < cursor; index++) advancePrefix(cached.model, events[index]!);
        const state = snapshotPrefix(cached.model, cursor, events);
        lastReplayCache.set(trace, { cursor, evidenceQualified: qualified, model: cached.model, state });
        return state;
      }
    }
  }
  const events = trace.orderedEvents.slice(0, cursor);
  const model = prefixModel(trace);
  for (const event of events) advancePrefix(model, event);
  const state = snapshotPrefix(model, cursor, events);
  if (cacheable) {
    lastReplayCache.set(trace, { cursor, evidenceQualified: state.evidenceQualified, model, state });
  }
  return state;
}
