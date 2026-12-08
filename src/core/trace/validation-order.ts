// Validates thread and call lifetimes and ordering claims
// Keeps gaps and incomplete captures distinct from contradictions

import type { TraceBundle, TraceEvent } from "../trace";
import { reject, type Indexes } from "./validation-context";

interface CallHistory { entered: boolean; used: boolean; ended: boolean }
interface ThreadHistory {
  previous: string | null;
  started: boolean;
  ended: boolean;
  anyEvent: boolean;
  context: string[];
  calls: Map<string, CallHistory>;
}

function finishScope(context: string[], callId: string, complete: boolean): void {
  const index = context.lastIndexOf(callId);
  if (complete && index >= 0 && index !== context.length - 1) reject("Impossible nested scope return");
  // Incomplete captures may have lost a nested return, so keep their records
  if (index >= 0) context.splice(index, 1);
}

function advanceCall(event: TraceEvent, history: ThreadHistory, complete: boolean): void {
  if (event.callId === null) return;
  const call = history.calls.get(event.callId) ?? { entered: false, used: false, ended: false };
  if (call.ended) reject("Event follows call end");
  if (event.kind === "scopeenter") {
    if (call.entered || call.used) reject("Repeated or late scope entry");
    call.entered = true;
    history.context.push(event.callId);
  } else {
    call.used = true;
    if (event.kind === "scopeexit" || event.kind === "scopeabort") {
      call.ended = true;
      finishScope(history.context, event.callId, complete);
    }
  }
  history.calls.set(event.callId, call);
}

function advanceThread(event: TraceEvent, history: ThreadHistory, complete: boolean): void {
  if (history.previous === event.sequence) reject("Duplicate thread sequence");
  if (history.previous !== null && BigInt(event.sequence) !== BigInt(history.previous) + 1n) {
    // A missing event can have changed the active nesting on this thread
    history.context.length = 0;
  }
  if (event.scopeContext) history.context.length = 0;
  history.previous = event.sequence;
  if (history.ended) reject("Event follows thread end");
  if (event.kind === "threadstart") {
    if (history.started || history.anyEvent) reject("Repeated or late thread start");
    history.started = true;
  }
  history.anyEvent = true;
  if (event.kind === "threadend") history.ended = true;
  advanceCall(event, history, complete);
}

function validateThreadHistory(events: TraceEvent[], complete: boolean): void {
  // Sequence text can exceed the exact range of JavaScript numbers
  events.sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : BigInt(a.sequence) > BigInt(b.sequence) ? 1 : 0);
  const history: ThreadHistory = { previous: null, started: false, ended: false, anyEvent: false, context: [], calls: new Map() };
  for (const event of events) advanceThread(event, history, complete);
}

export function validateLifetimes(events: TraceEvent[], complete: boolean): void {
  const threads = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const list = threads.get(event.threadId) ?? [];
    list.push(event);
    threads.set(event.threadId, list);
  }
  for (const list of threads.values()) validateThreadHistory(list, complete);
}

function validateBarrierRelation(before: TraceEvent, after: TraceEvent): void {
  // An ordering claim names both the observed barrier instance and generation
  if (before.kind !== "barrierarrive" || after.kind !== "barrierleave" || before.resourceInstanceId === null ||
      before.value === null || before.resourceInstanceId !== after.resourceInstanceId || before.value !== after.value) reject("Invalid barrier relation");
}

function validateJoinRelation(before: TraceEvent, after: TraceEvent): void {
  if (before.kind !== "threadend" || after.kind !== "joincomplete" || before.threadId !== after.joinedThreadId) reject("Invalid join relation");
}

function validateRelation(relation: TraceBundle["relations"][number], indexes: Indexes, keys: Set<string>): void {
  const before = indexes.events.get(relation.beforeId);
  const after = indexes.events.get(relation.afterId);
  if (!before || !after || before.id === after.id) reject("Invalid ordering reference");
  const key = JSON.stringify([relation.beforeId, relation.afterId, relation.kind]);
  if (keys.has(key)) reject("Duplicate ordering relation");
  keys.add(key);
  if (relation.kind === "barrier") validateBarrierRelation(before, after);
  if (relation.kind === "join") validateJoinRelation(before, after);
}

export function validateRelations(bundle: TraceBundle, indexes: Indexes): void {
  const keys = new Set<string>();
  for (const relation of bundle.relations) validateRelation(relation, indexes, keys);
}
