// Validates native evidence for an active wait cycle
// Connects observed waiting threads to supported lock owners
// Returns a cycle only when the witness is coherent

import { z } from "zod";
import { decimal, identity, NATIVE_JOURNAL_BYTES, parseNativeObservations, type NativeJournalChannel, type NativeLockMode, type NativeObservations, type ObservedThread } from "../../journal/records";
import { matchesFutexRange, parseFutexWait, type FrozenWaitSnapshot, type FutexWait, type TaskReading } from "./snapshot";
import { parseUnambiguousJson } from "../../recording/input";
import { utf8ByteLength } from "../../trace/primitives";

const id = z.number().int().positive().safe();
const task = z.strictObject({ pid: id, tid: id, state: z.string().min(1).max(2), wchan: z.string().max(128), syscall: z.string().max(512) });
const snapshot = z.strictObject({ pid: id, architecture: z.literal("x64"), before: z.array(task).max(4096), tasks: z.array(task).min(1).max(4096) });
const futexWords = z.array(z.strictObject({ pid: id, tid: id, address: decimal, word: z.number().int().min(0).max(0xffff_ffff) })).max(4096);
const schema = z.strictObject({ schemaVersion: z.literal(1), probes: z.string().max(262_144), streamComplete: z.literal(true), snapshot, futexWords });
const linkedSchema = z.strictObject({ schemaVersion: z.literal(2), journalBytes: z.number().int().positive().max(NATIVE_JOURNAL_BYTES),
  journalSha256: z.string().regex(/^[a-f0-9]{64}$/), streamComplete: z.literal(true), snapshot, futexWords });
const evidenceSchema = z.discriminatedUnion("schemaVersion", [schema, linkedSchema]);

export const WaitSamplingFailureSchema = z.enum(["no-qualified-wait", "unsupported-host", "journal-limit", "sample-failed",
  "no-mutex-records", "invalid-journal", "incomplete-mutex-history", "no-futex-sleeper", "no-candidate-cycle",
  "snapshot-rejected", "candidate-custody-unqualified", "snapshot-custody-unqualified"]);
export type WaitSamplingFailure = z.infer<typeof WaitSamplingFailureSchema>;

export type NativeWaitEvidence = z.infer<typeof schema>;
export type LinkedNativeWaitEvidence = z.infer<typeof linkedSchema>;
export type NativeWaitEdgeMode = NativeLockMode | "thread-join";
export interface NativeWaitEdge {
  pid: number;
  waiterTid: number;
  ownerTid: number;
  lockId: string;
  address: string;
  size: string;
  mode: NativeWaitEdgeMode;
  modeSite: string;
  requestSite: string;
  acquisitionSite: string;
  futexAddress: string;
  futexWord: number;
}
export interface NativeWaitCycle { edges: NativeWaitEdge[] }
interface NativeCandidateEdge { pid: number; ownerTid: number; lockId: string; address: string; modeSite: string; mode: NativeWaitEdgeMode }

type WaitWord = NativeWaitEvidence["futexWords"][number];

function taskIndex(tasks: TaskReading[]): Map<string, TaskReading> | null {
  const result = new Map<string, TaskReading>();
  const tids = new Set<number>();
  for (const item of tasks) {
    const key = identity(item.pid, item.tid);
    if (result.has(key) || tids.has(item.tid)) return null;
    result.set(key, item); tids.add(item.tid);
  }
  return result;
}

function isStoppedTask(task: TaskReading | undefined): boolean {
  return task !== undefined && (task.state === "T" || task.state === "t");
}

function wordIndex(words: WaitWord[], tasks: Map<string, TaskReading>): Map<string, WaitWord> | null {
  const result = new Map<string, WaitWord>();
  for (const word of words) {
    const thread = identity(word.pid, word.tid);
    const key = `${thread}:${word.address}`;
    if (!isStoppedTask(tasks.get(thread)) || result.has(key)) return null;
    result.set(key, word);
  }
  return result;
}

function sameWait(earlier: FutexWait, current: FutexWait): boolean {
  return earlier.address === current.address && earlier.expected === current.expected &&
    earlier.operation === current.operation && earlier.private === current.private;
}

function waiting(before: TaskReading | undefined, stopped: TaskReading | undefined, snapshot: FrozenWaitSnapshot) {
  if (!before || !isStoppedTask(stopped) || before.state !== "S" || !/futex/i.test(before.wchan)) return null;
  const earlier = parseFutexWait(before.syscall, snapshot.architecture);
  const current = parseFutexWait(stopped!.syscall, snapshot.architecture);
  return earlier && current && sameWait(earlier, current) ? current : null;
}

function evidenceIndex(input: NativeWaitEvidence) {
  const tasks = taskIndex(input.snapshot.tasks);
  const before = taskIndex(input.snapshot.before);
  if (!tasks || !before || !tasks.has(identity(input.snapshot.pid, input.snapshot.pid)) ||
      [...tasks.values(), ...before.values()].some((item) => item.pid !== input.snapshot.pid) ||
      [...tasks.values()].some((item) => !isStoppedTask(item) && item.state !== "Z") ||
      ![...tasks.values()].some((item) => isStoppedTask(item))) return null;
  const words = wordIndex(input.futexWords, tasks);
  if (!words) return null;
  return { tasks, before, words };
}

function isSpecialPthread(mode: NativeLockMode): boolean {
  return mode === "pthread-recursive" || mode === "pthread-errorcheck";
}

function supportsWait(mode: NativeLockMode, self: boolean): boolean {
  // Recursive relock succeeds and error-checking relock returns without waiting
  if (isSpecialPthread(mode)) return !self;
  return mode === "pthread-default" || mode === "pthread-normal" || mode === "rust-std-mutex";
}

function waitTarget(thread: ObservedThread, observations: NativeObservations) {
  if (!thread.pending?.blocking) return null;
  const lock = observations.locks.get(identity(thread.pid, thread.pending.lockId));
  if (!lock?.owner || !supportsWait(lock.mode, lock.owner.tid === thread.tid)) return null;
  return { lock, owner: lock.owner, requestSite: thread.pending.site };
}

function candidate(thread: ObservedThread, input: NativeWaitEvidence, observations: NativeObservations,
  index: NonNullable<ReturnType<typeof evidenceIndex>>): NativeWaitEdge | null {
  const target = waitTarget(thread, observations);
  // A zombie task cannot remain an active lock owner in a live cycle
  if (!target || !isStoppedTask(index.tasks.get(identity(thread.pid, target.owner.tid)))) return null;
  const { lock, owner, requestSite } = target;
  const key = identity(thread.pid, thread.tid);
  const wait = waiting(index.before.get(key), index.tasks.get(key), input.snapshot);
  if (!wait) return null;
  // Qualified glibc special mutexes block on the private low-level lock word
  if (isSpecialPthread(lock.mode) &&
      (!wait.private || wait.operation !== "wait" || wait.address !== lock.address || wait.expected !== 2)) return null;
  const word = index.words.get(`${key}:${wait.address}`);
  if (!word || !matchesFutexRange(wait, lock.address, lock.size, word.word)) return null;
  return { pid: thread.pid, waiterTid: thread.tid, ownerTid: owner.tid, lockId: lock.lockId,
    address: lock.address, size: lock.size, mode: lock.mode, modeSite: lock.creationSite, requestSite,
    acquisitionSite: owner.site, futexAddress: wait.address, futexWord: word.word };
}

function inActiveMutexRange(address: string, ranges: ReadonlyArray<{ start: bigint; end: bigint }> | undefined): boolean {
  if (!ranges?.length) return false;
  const value = BigInt(address);
  return ranges.some(({ start, end }) => value >= start && value + 4n <= end);
}

function joinTargets(thread: ObservedThread, observations: NativeObservations) {
  if (thread.pending?.blocking || !thread.pendingJoins.length) return [];
  const resolved: Array<{ targetTid: number; targetSite: string; requestSite: string }> = [];
  const seen = new Set<number>();
  for (const join of thread.pendingJoins) {
    // Require an observed thread-start for the joined token rather than inferring from a bare tid
    if (join.threadToken === "0") continue;
    const tokenInfo = observations.threadTokens.get(identity(thread.pid, join.threadToken));
    if (!tokenInfo || (join.targetTid !== null && tokenInfo.tid !== join.targetTid)) continue;
    const targetTid = tokenInfo.tid;
    if (targetTid === thread.tid || seen.has(targetTid)) continue;
    const target = observations.threads.get(identity(thread.pid, targetTid));
    // A worker that has already returned from its entry function is exiting rather than deadlocked
    if (!target || target.functionReturned) continue;
    seen.add(targetTid);
    resolved.push({ targetTid, targetSite: tokenInfo.site, requestSite: join.site });
  }
  return resolved;
}

function joinCandidates(thread: ObservedThread, input: NativeWaitEvidence, observations: NativeObservations,
  index: NonNullable<ReturnType<typeof evidenceIndex>>): NativeWaitEdge[] {
  const targets = joinTargets(thread, observations);
  if (!targets.length) return [];
  const key = identity(thread.pid, thread.tid);
  // Require a stable kernel futex wait outside any active mutex range across the frozen snapshot
  const wait = waiting(index.before.get(key), index.tasks.get(key), input.snapshot);
  if (!wait || inActiveMutexRange(wait.address, observations.activeRanges.get(thread.pid))) return [];
  const edges: NativeWaitEdge[] = [];
  for (const target of targets) {
    if (!isStoppedTask(index.tasks.get(identity(thread.pid, target.targetTid)))) continue;
    edges.push({ pid: thread.pid, waiterTid: thread.tid, ownerTid: target.targetTid, lockId: "0",
      address: wait.address, size: "4", mode: "thread-join", modeSite: target.targetSite,
      requestSite: target.requestSite, acquisitionSite: target.targetSite,
      futexAddress: wait.address, futexWord: wait.expected });
  }
  return edges;
}

function candidateEdges(input: NativeWaitEvidence, observations: NativeObservations): Map<string, NativeWaitEdge[]> | null {
  const index = evidenceIndex(input);
  if (!index) return null;
  const edges = new Map<string, NativeWaitEdge[]>();
  for (const thread of observations.threads.values()) {
    const edge = candidate(thread, input, observations, index);
    if (edge) {
      edges.set(identity(thread.pid, thread.tid), [edge]);
    } else {
      const joins = joinCandidates(thread, input, observations, index);
      if (joins.length) edges.set(identity(thread.pid, thread.tid), joins);
    }
  }
  return edges;
}

function findCycles<T extends { pid: number; ownerTid: number; mode: NativeWaitEdgeMode }>(edges: Map<string, readonly T[]>): T[][] {
  // Partition into strongly connected components so pure thread-join cycles never mask mutex cycles
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: Set<string>[] = [];

  const strongConnect = (node: string): void => {
    indices.set(node, nextIndex);
    lowlink.set(node, nextIndex);
    nextIndex++;
    stack.push(node);
    onStack.add(node);
    for (const edge of edges.get(node) ?? []) {
      const target = identity(edge.pid, edge.ownerTid);
      if (!indices.has(target)) {
        strongConnect(target);
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(target)!));
      } else if (onStack.has(target)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(target)!));
      }
    }
    if (lowlink.get(node) === indices.get(node)) {
      const component = new Set<string>();
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.add(member);
        if (member === node) break;
      }
      components.push(component);
    }
  };

  for (const node of edges.keys()) {
    if (!indices.has(node)) strongConnect(node);
  }

  const nodeComponent = new Map<string, Set<string>>();
  for (const component of components) {
    for (const member of component) nodeComponent.set(member, component);
  }

  const cycles: T[][] = [];
  const seenCycles = new Set<string>();
  const recordCycle = (cycle: T[]): void => {
    const signature = cycle.map((edge) => `${edge.pid}:${edge.ownerTid}:${edge.mode}`).sort().join("|");
    if (!seenCycles.has(signature)) {
      seenCycles.add(signature);
      cycles.push(cycle);
    }
  };

  // Traverse nodes in insertion order so discovered cycles keep deterministic starting edges
  for (const source of edges.keys()) {
    const component = nodeComponent.get(source);
    if (!component) continue;
    // Every reported deadlock cycle must involve at least one verified mutex wait edge
    for (const firstEdge of edges.get(source) ?? []) {
      if (firstEdge.mode === "thread-join") continue;
      const start = identity(firstEdge.pid, firstEdge.ownerTid);
      if (!component.has(start)) continue;
      if (start === source) { recordCycle([firstEdge]); continue; }
      const parents = new Map<string, { readonly from: string; readonly edge: T }>();
      const queue = [start];
      const seen = new Set<string>(queue);
      let found = false;
      for (let cursor = 0; cursor < queue.length && !found; cursor++) {
        const current = queue[cursor]!;
        for (const edge of edges.get(current) ?? []) {
          const next = identity(edge.pid, edge.ownerTid);
          if (!component.has(next) || seen.has(next)) continue;
          parents.set(next, { from: current, edge });
          if (next === source) { found = true; break; }
          seen.add(next);
          queue.push(next);
        }
      }
      if (!found) continue;
      const tail: T[] = [];
      for (let current = source; current !== start;) {
        const step = parents.get(current)!;
        tail.push(step.edge);
        current = step.from;
      }
      tail.reverse();
      recordCycle([firstEdge, ...tail]);
    }
  }
  return cycles;
}

// This is conditional on the producer's stated interception and process-boundary coverage
export function analyzeNativeWaitCycles(input: unknown, sites: ReadonlySet<string>, retainedJournal?: string): NativeWaitCycle[] {
  const parsed = evidenceSchema.safeParse(input);
  if (!parsed.success) return [];
  const item = parsed.data;
  const probes = item.schemaVersion === 1 ? item.probes : retainedJournal;
  if (probes === undefined || (item.schemaVersion === 2 && utf8ByteLength(probes) !== item.journalBytes)) return [];
  const observations = parseNativeObservations(probes, sites);
  if (!observations) return [];
  if ([...observations.threads.values()].some((thread) => thread.pid !== item.snapshot.pid)) return [];
  const normalized: NativeWaitEvidence = { schemaVersion: 1, probes, streamComplete: true, snapshot: item.snapshot, futexWords: item.futexWords };
  const edges = candidateEdges(normalized, observations);
  return edges ? findCycles(edges).map((cycle) => ({ edges: cycle })) : [];
}

export function analyzeNativeWait(input: unknown, sites: ReadonlySet<string>, retainedJournal?: string): NativeWaitCycle | null {
  return analyzeNativeWaitCycles(input, sites, retainedJournal)[0] ?? null;
}

// A linked witness is usable only after its journal digest is verified at import
export function linkedWaitDigest(raw: string): string | null {
  try {
    const parsed = linkedSchema.safeParse(parseUnambiguousJson(raw));
    return parsed.success ? parsed.data.journalSha256 : null;
  } catch { return null; }
}

export function parseNativeWaitReportCycles(raw: string, sites: ReadonlySet<string>, retainedProbes?: string): NativeWaitCycle[] {
  let input: unknown;
  try { input = parseUnambiguousJson(raw); }
  catch { return []; }
  if (retainedProbes !== undefined && typeof input === "object" && input !== null && "probes" in input &&
    (typeof input.probes !== "string" ||
      (!retainedProbes.startsWith(input.probes) && !input.probes.startsWith(retainedProbes)))) return [];
  return analyzeNativeWaitCycles(input, sites, retainedProbes);
}

export function parseNativeWaitReport(raw: string, sites: ReadonlySet<string>, retainedProbes?: string,
  cycleIndex = 0): NativeWaitCycle | null {
  return parseNativeWaitReportCycles(raw, sites, retainedProbes)[cycleIndex] ?? null;
}

// A possible cycle only triggers a snapshot; it is not detector evidence by itself
export function hasNativeCycle(probes: string, sites: ReadonlySet<string>): boolean {
  const observations = parseNativeObservations(probes, sites);
  if (!observations) return false;
  return hasObservedNativeCycle(observations);
}

// The capture monitor already validated this snapshot and need not decode it again
export function observedNativeCycles(observations: NativeObservations, unqualified?: ReadonlySet<string>): { edges: NativeCandidateEdge[] }[] {
  const edges = new Map<string, NativeCandidateEdge[]>();
  for (const thread of observations.threads.values()) {
    const target = waitTarget(thread, observations);
    if (target && !unqualified?.has(identity(thread.pid, target.lock.lockId))) {
      edges.set(identity(thread.pid, thread.tid), [{ pid: thread.pid, ownerTid: target.owner.tid,
        lockId: target.lock.lockId, address: target.lock.address, modeSite: target.lock.creationSite, mode: target.lock.mode }]);
      continue;
    }
    const joins = joinTargets(thread, observations);
    if (joins.length) {
      edges.set(identity(thread.pid, thread.tid), joins.map((join) => ({
        pid: thread.pid, ownerTid: join.targetTid, lockId: "0", address: "0", modeSite: join.targetSite, mode: "thread-join" as const,
      })));
    }
  }
  return findCycles(edges).map((cycle) => ({ edges: cycle }));
}

export function hasObservedNativeCycle(observations: NativeObservations, unqualified?: ReadonlySet<string>): boolean {
  return observedNativeCycles(observations, unqualified).length > 0;
}

// Assesses only the mutex relationships recorded at one frozen instant
export type NativeWaitSampleAssessment =
  | { kind: "invalid" }
  | { kind: "incomplete"; candidateWaits: number; assessedWaits: number; excludedWaits: number }
  | { kind: "sampled"; edges: NativeWaitEdge[]; assessedWaits: number; otherThreads: number }
  | { kind: "cycle"; cycles: NativeWaitCycle[] };

export interface NativeWaitSampleContext {
  readonly sites: ReadonlySet<string>;
  readonly journal: string;
  readonly journalChannel?: NativeJournalChannel | undefined;
  readonly journalTruncated: boolean;
  // This digest must be computed from journal bytes, not copied from the snapshot
  readonly verifiedJournalSha256?: string | undefined;
  readonly targetPid: number;
  readonly unqualifiedLocks: ReadonlySet<string>;
}

// Check the stopped task inventory even when the retained journal is incomplete
function snapshotShape(input: unknown, targetPid: number): NativeWaitEvidence | LinkedNativeWaitEvidence | null {
  const parsed = evidenceSchema.safeParse(input);
  if (!parsed.success || utf8ByteLength(JSON.stringify(parsed.data)) > 262_144 ||
      parsed.data.snapshot.pid !== targetPid) return null;
  const item = parsed.data;
  const normalized: NativeWaitEvidence = { schemaVersion: 1, probes: item.schemaVersion === 1 ? item.probes : "",
    streamComplete: true, snapshot: item.snapshot, futexWords: item.futexWords };
  const index = evidenceIndex(normalized);
  if (!index || index.before.size !== index.tasks.size || [...index.tasks.keys()].some((key) => !index.before.has(key))) return null;
  return item;
}

export function validateNativeWaitSnapshotShape(input: unknown, targetPid: number): boolean {
  return snapshotShape(input, targetPid) !== null;
}

// Bind a valid stopped-state attachment to the complete journal bytes
export function validateNativeWaitSnapshot(input: unknown, context: NativeWaitSampleContext): NativeWaitEvidence | null {
  const item = snapshotShape(input, context.targetPid);
  if (!item || context.journalTruncated) return null;
  if (item.schemaVersion === 1 ? item.probes !== context.journal :
      utf8ByteLength(context.journal) !== item.journalBytes ||
      context.verifiedJournalSha256 !== item.journalSha256) return null;
  return { schemaVersion: 1, probes: context.journal, streamComplete: true, snapshot: item.snapshot, futexWords: item.futexWords };
}

export function assessNativeWaitSample(input: unknown, context: NativeWaitSampleContext): NativeWaitSampleAssessment {
  const normalized = validateNativeWaitSnapshot(input, context);
  if (!normalized) return { kind: "invalid" };
  const observations = parseNativeObservations(context.journalChannel ?? context.journal, context.sites);
  if (!observations || [...observations.threads.values()].some((thread) => thread.pid !== normalized.snapshot.pid)) return { kind: "invalid" };
  const index = evidenceIndex(normalized)!;
  const pending = [...observations.threads.values()].filter((thread) => thread.pending?.blocking);
  const mutexEdges = new Map<string, NativeWaitEdge>();
  const graph = new Map<string, NativeWaitEdge[]>();
  for (const thread of pending) {
    const edge = candidate(thread, normalized, observations, index);
    // A failed custody proof cannot support a wait relationship
    if (edge && !context.unqualifiedLocks.has(identity(edge.pid, edge.lockId))) {
      const key = identity(edge.pid, edge.waiterTid);
      mutexEdges.set(key, edge);
      graph.set(key, [edge]);
    }
  }
  for (const thread of observations.threads.values()) {
    if (thread.pending?.blocking || !thread.pendingJoins.length) continue;
    const joins = joinCandidates(thread, normalized, observations, index);
    if (joins.length) graph.set(identity(thread.pid, thread.tid), joins);
  }
  const cycles = findCycles(graph).map((cycle) => ({ edges: cycle }));
  if (cycles.length) return { kind: "cycle", cycles };
  if (!pending.length || mutexEdges.size !== pending.length) return { kind: "incomplete", candidateWaits: pending.length,
    assessedWaits: mutexEdges.size, excludedWaits: pending.length - mutexEdges.size };
  // Other threads may be waiting on operations outside the sampled mutex graph
  return { kind: "sampled", edges: [...mutexEdges.values()], assessedWaits: mutexEdges.size,
    otherThreads: index.tasks.size - mutexEdges.size };
}
