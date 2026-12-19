// Defines native lock and thread observation records
// Validates bounded identities and numeric fields
// Provides the shared types used by wait analysis

import { z } from "zod";
import { parseUnambiguousJson } from "../recording/input";
import { positiveU64DecimalSchema, u64DecimalSchema, utf8ByteLength } from "../trace/primitives";

export const decimal = u64DecimalSchema;
const positive = positiveU64DecimalSchema;
const site = z.string().regex(/^[a-z0-9-]{1,63}$/);
const status = z.string().regex(/^(0|-?[1-9][0-9]{0,9})$/);
const base = { site, pid: positive, tid: positive, seq: positive, status, observationOrder: positive.optional() };
const mode = z.enum(["pthread-default", "pthread-normal", "pthread-recursive", "pthread-errorcheck", "pthread-unknown", "rust-std-mutex"]);
const lockFields = { ...base, lockId: positive, address: positive, size: positive };
const threadFields = { ...base, threadToken: decimal, targetTid: decimal, parentTid: decimal, libcThreadProvider: z.literal("glibc").optional() };
const threadWithProvider = z.strictObject({ ...threadFields, kind: z.enum(["thread-create-end", "join-end"]) })
  .refine((item) => item.libcThreadProvider === undefined || item.status === "0");
const lockCreatedRecord = z.strictObject({ ...lockFields, kind: z.literal("lock-created"), mode, handoff: z.literal("normal-private-v1").optional() });
const lockAcquiredRecord = z.strictObject({ ...lockFields, kind: z.literal("lock-acquired"), predecessorToken: decimal.optional() });
const lockReleaseStartRecord = z.strictObject({ ...lockFields, kind: z.literal("lock-release-start"), releaseToken: positive.optional(), unowned: z.literal("1").optional() });
const lockReleaseEndRecord = z.strictObject({ ...lockFields, kind: z.enum(["lock-released", "lock-release-failed"]), releaseToken: positive.optional() });
const lockOtherRecord = z.strictObject({ ...lockFields, kind: z.enum(["lock-request", "lock-try-request", "lock-failed", "lock-destroyed", "lock-destroy-failed", "lock-coverage-lost", "lock-observation-end"]) });
const threadOtherRecord = z.strictObject({ ...threadFields, kind: z.enum(["thread-start", "thread-function-return", "thread-create-start", "join-start"]) })
  .refine((item) => item.libcThreadProvider === undefined);
export const nativeObservationSchema = z.discriminatedUnion("kind", [
  lockCreatedRecord,
  lockAcquiredRecord,
  lockReleaseStartRecord,
  lockReleaseEndRecord,
  lockOtherRecord,
  threadOtherRecord,
  threadWithProvider,
]);
export type NativeObservation = z.infer<typeof nativeObservationSchema>;
type LockRecord = z.infer<typeof lockCreatedRecord> | z.infer<typeof lockAcquiredRecord> | z.infer<typeof lockReleaseStartRecord> |
  z.infer<typeof lockReleaseEndRecord> | z.infer<typeof lockOtherRecord>;
type ThreadRecord = z.infer<typeof threadOtherRecord> | z.infer<typeof threadWithProvider>;
export type NativeLockMode = z.infer<typeof mode>;

export function rejectsForeignUnlock(mode: NativeLockMode): boolean {
  return mode === "pthread-errorcheck" || mode === "pthread-recursive";
}

export function isLockAttempt(kind: NativeObservation["kind"]): kind is "lock-request" | "lock-try-request" {
  return kind === "lock-request" || kind === "lock-try-request";
}

interface PendingRelease {
  lockId: string;
  address: string;
  size: string;
  site: string;
  token: string | null;
  owned: boolean;
  nested: boolean;
  superseded?: boolean;
}

export interface ObservedLock {
  pid: number;
  lockId: string;
  address: string;
  size: string;
  creationSite: string;
  mode: NativeLockMode;
  handoff: boolean;
  owner: { tid: number; site: string } | null;
  depth: number;
  pendingRelease?: PendingRelease;
  state: "active" | "destroyed" | "observation-ended";
}
interface PendingLock { lockId: string; site: string; blocking: boolean }
export interface PendingJoin { threadToken: string; targetTid: number | null; site: string }
export interface ObservedThread {
  pid: number;
  tid: number;
  sequence: bigint;
  pending: PendingLock | null;
  pendingJoins: PendingJoin[];
  functionReturned: boolean;
  release: PendingRelease | null;
}
export interface NativeObservations {
  locks: Map<string, ObservedLock>;
  threads: Map<string, ObservedThread>;
  threadTokens: Map<string, { tid: number; site: string }>;
  activeRanges: Map<number, Array<{ start: bigint; end: bigint }>>;
  uncertainReleases: Set<string>;
}

export interface NativeJournal {
  readonly status: "valid" | "incomplete" | "invalid";
  readonly records: readonly NativeObservation[];
  readonly reason: string | null;
}

// This matches the maximum native channel retained by capture and import
export const NATIVE_JOURNAL_BYTES = 2_097_152;

export interface NativeJournalChannel {
  readonly text: string;
  readonly truncated: boolean;
}

interface DecodedJournalShape {
  readonly raw: string;
  readonly status: NativeJournal["status"];
  readonly records: readonly NativeObservation[];
  readonly reason: string | null;
  readonly sites: readonly string[];
}
const channelShapeCache = new WeakMap<NativeJournalChannel, { complete?: DecodedJournalShape; truncated?: DecodedJournalShape }>();

function decodeNativeJournalShape(raw: string, truncated: boolean): DecodedJournalShape {
  const invalid = (reason: string): DecodedJournalShape => ({ raw, status: "invalid", records: [], reason, sites: [] });
  if (raw.length > NATIVE_JOURNAL_BYTES || (raw.length * 3 > NATIVE_JOURNAL_BYTES && utf8ByteLength(raw) > NATIVE_JOURNAL_BYTES)) {
    return invalid("The native journal exceeds its size limit.");
  }
  if (!raw && !truncated) return { raw, status: "valid", records: [], reason: null, sites: [] };
  if (!truncated && !raw.endsWith("\n")) return invalid("The native journal ends with an incomplete record.");
  const finalNewline = raw.lastIndexOf("\n");
  const text = finalNewline < 0 ? "" : raw.slice(0, finalNewline);
  const records: NativeObservation[] = [];
  const seenSites = new Set<string>();
  let coverageLost = false;
  try {
    for (const line of text ? text.split("\n") : []) {
      const value = parseUnambiguousJson(line);
      const parsed = nativeObservationSchema.safeParse(value);
      if (!parsed.success || safeNumber(parsed.data.pid) === null || safeNumber(parsed.data.tid) === null ||
          ("lockId" in parsed.data && BigInt(parsed.data.address) + BigInt(parsed.data.size) > 1n << 64n)) {
        return invalid("A native journal record has an invalid shape or source site.");
      }
      seenSites.add(parsed.data.site);
      if (parsed.data.kind === "lock-coverage-lost") {
        if (parsed.data.status !== "1") return invalid("A mutex coverage-loss marker is invalid.");
        coverageLost = true;
      } else if (!coverageLost) records.push(parsed.data);
    }
  } catch { return invalid("The native journal contains invalid JSON."); }
  return {
    raw,
    status: truncated || coverageLost ? "incomplete" : "valid",
    records: Object.freeze(records),
    reason: coverageLost ? "Mutex observation coverage was lost." : truncated ? "The native journal was truncated." : null,
    sites: [...seenSites],
  };
}

function finalizeDecodedJournal(entry: DecodedJournalShape, sites: ReadonlySet<string>): NativeJournal {
  if (entry.status === "invalid") return { status: "invalid", records: [], reason: entry.reason };
  for (const site of entry.sites) {
    if (!sites.has(site)) return { status: "invalid", records: [], reason: "A native journal record has an invalid shape or source site." };
  }
  return { status: entry.status, records: entry.records, reason: entry.reason };
}

// The decoder validates record shape without assuming target operations succeeded
export function decodeNativeJournal(raw: string, sites: ReadonlySet<string>, truncated: boolean): NativeJournal {
  return finalizeDecodedJournal(decodeNativeJournalShape(raw, truncated), sites);
}

// Reuses the decoded journal shape across review and viewer passes for the same retained channel object
export function decodeNativeChannel(channel: NativeJournalChannel, sites: ReadonlySet<string>, truncated = channel.truncated): NativeJournal {
  let slot = channelShapeCache.get(channel);
  const cached = truncated ? slot?.truncated : slot?.complete;
  if (cached && cached.raw === channel.text) return finalizeDecodedJournal(cached, sites);
  const entry = decodeNativeJournalShape(channel.text, truncated);
  if (!slot) {
    slot = {};
    channelShapeCache.set(channel, slot);
  }
  if (truncated) slot.truncated = entry;
  else slot.complete = entry;
  return finalizeDecodedJournal(entry, sites);
}

export const identity = (pid: number, id: number | string): string => `${pid}:${id}`;

function safeNumber(value: string): number | null {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function rangePosition(ranges: ReadonlyArray<{ start: bigint }>, address: bigint): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle]!.start < address) low = middle + 1;
    else high = middle;
  }
  return low;
}

function createLock(item: Extract<LockRecord, { kind: "lock-created" }>, thread: ObservedThread, state: NativeObservations): boolean {
  const key = identity(thread.pid, item.lockId);
  const start = BigInt(item.address);
  const end = start + BigInt(item.size);
  if (state.locks.has(key) || item.status !== "0" || end > 1n << 64n ||
    (item.handoff !== undefined && item.mode !== "pthread-normal" && item.mode !== "pthread-default")) return false;
  const ranges = state.activeRanges.get(thread.pid) ?? [];
  const position = rangePosition(ranges, start);
  // Adjacent mutexes are valid; two live generations cannot occupy the same bytes
  if ((position > 0 && ranges[position - 1]!.end > start) || (position < ranges.length && ranges[position]!.start < end)) return false;
  ranges.splice(position, 0, { start, end });
  state.activeRanges.set(thread.pid, ranges);
  state.locks.set(key, { pid: thread.pid, lockId: item.lockId, address: item.address, size: item.size,
    creationSite: item.site, mode: item.mode, handoff: item.handoff !== undefined, owner: null, depth: 0, state: "active" });
  return true;
}

function requestLock(item: LockRecord, thread: ObservedThread): boolean {
  if (thread.pending || item.status !== "0") return false;
  thread.pending = { lockId: item.lockId, site: item.site, blocking: item.kind === "lock-request" };
  return true;
}

function finishRequest(item: LockRecord, thread: ObservedThread, lock: ObservedLock): boolean {
  if (!thread.pending || thread.pending.lockId !== item.lockId || thread.pending.site !== item.site) return false;
  thread.pending = null;
  if (item.kind === "lock-failed") return item.status !== "0";
  // A poisoned Rust mutex still returns an owned guard
  if (item.status !== "0" && !(lock.mode === "rust-std-mutex" && item.status === "1")) return false;
  if (lock.owner && (lock.mode !== "pthread-recursive" || lock.owner.tid !== thread.tid)) return false;
  // A successful acquisition can precede the previous owner's return from
  // unlock or cond_wait. Only the current ownership is established here
  const release = lock.pendingRelease;
  if (release && item.kind === "lock-acquired") {
    release.superseded = release.token !== null
      ? release.token === item.predecessorToken
      : rejectsForeignUnlock(lock.mode);
    delete lock.pendingRelease;
  }
  lock.owner ??= { tid: thread.tid, site: item.site };
  lock.depth++;
  return true;
}

function releaseLock(item: Extract<LockRecord, { kind: "lock-release-start" | "lock-released" | "lock-release-failed" }>,
  thread: ObservedThread, lock: ObservedLock): boolean {
  if (thread.pending || thread.release || item.status !== "0") return false;
  const owned = lock.owner?.tid === thread.tid;
  if (item.kind === "lock-release-start" && item.unowned &&
      (owned || item.releaseToken !== undefined || !lock.handoff || lock.mode !== "pthread-default")) return false;
  if (item.releaseToken !== undefined && !owned) return false;
  const nested = owned && lock.depth > 1;
  thread.release = { lockId: item.lockId, address: item.address, size: item.size, site: item.site,
    token: item.releaseToken ?? null, owned, nested };
  // Only the outermost unlock can expose the mutex to another thread
  if (owned && --lock.depth === 0) {
    lock.owner = null;
    lock.pendingRelease = thread.release;
  }
  return true;
}

function endLock(item: LockRecord, thread: ObservedThread, state: NativeObservations, existing: ObservedLock): boolean {
  if (item.status !== "0" || existing.owner) return false;
  if ([...state.threads.values()].some((candidate) => candidate.pid === thread.pid && candidate.pending?.lockId === item.lockId)) return false;
  existing.state = item.kind === "lock-observation-end" ? "observation-ended" : "destroyed";
  const ranges = state.activeRanges.get(thread.pid)!;
  ranges.splice(rangePosition(ranges, BigInt(existing.address)), 1);
  return true;
}

function sameLock(lock: ObservedLock | undefined, item: LockRecord): lock is ObservedLock {
  return lock !== undefined && lock.state === "active" && lock.address === item.address && lock.size === item.size;
}

function observeLock(item: LockRecord, thread: ObservedThread, state: NativeObservations, taintOnViolation = false): boolean {
  if (item.kind === "lock-created") return createLock(item, thread, state);
  if (item.kind === "lock-coverage-lost") return false;
  if (item.kind === "lock-released" || item.kind === "lock-release-failed") {
    const release = thread.release;
    if (!release || release.lockId !== item.lockId ||
        release.address !== item.address || release.size !== item.size || release.site !== item.site ||
        release.token !== (item.releaseToken ?? null)) return false;
    if (item.kind === "lock-released" && (item.status !== "0" || !release.owned)) {
      if (taintOnViolation && item.status === "0" && !release.owned) {
        state.uncertainReleases.add(identity(thread.pid, item.lockId));
        thread.release = null;
        return true;
      }
      return false;
    }
    const lock = state.locks.get(identity(thread.pid, item.lockId));
    if (lock?.pendingRelease === release) delete lock.pendingRelease;
    if (item.kind === "lock-release-failed") {
      if (!lock || lock.address !== item.address || lock.size !== item.size ||
          !rejectsForeignUnlock(lock.mode) || item.status !== "1" || release.owned) return false;
    }
    thread.release = null;
    return true;
  }
  const key = identity(thread.pid, item.lockId);
  const existing = state.locks.get(key);
  if (taintOnViolation && existing && existing.state === "destroyed" &&
      existing.address === item.address && existing.size === item.size) {
    state.uncertainReleases.add(key);
    return true;
  }
  if (!sameLock(existing, item)) return false;
  if (((item.kind === "lock-acquired" && item.predecessorToken !== undefined) ||
      (item.kind === "lock-release-start" && item.releaseToken !== undefined)) && !existing.handoff) return false;
  if (isLockAttempt(item.kind)) return requestLock(item, thread);
  if (item.kind === "lock-acquired" || item.kind === "lock-failed") return finishRequest(item, thread, existing);
  if (item.kind === "lock-release-start") return releaseLock(item, thread, existing);
  if (item.kind === "lock-observation-end") {
    // A finished observation ends the range, without claiming object destruction
    return existing.mode === "rust-std-mutex" &&
      ![...state.threads.values()].some((candidate) => candidate.pid === thread.pid && candidate.release?.lockId === item.lockId) &&
      endLock(item, thread, state, existing);
  }
  // These pthread profiles leave the live mutex unchanged when destruction is busy
  if (item.kind === "lock-destroy-failed") return item.status === "16" &&
    ["pthread-default", "pthread-normal", "pthread-errorcheck", "pthread-recursive"].includes(existing.mode);
  return endLock(item, thread, state, existing);
}

function observeThread(item: ThreadRecord, thread: ObservedThread, state: NativeObservations): boolean {
  if (item.kind === "thread-start") {
    if (item.targetTid !== item.tid) return false;
    if (item.threadToken !== "0") {
      const key = identity(thread.pid, item.threadToken);
      const existing = state.threadTokens.get(key);
      if (existing && existing.tid !== thread.tid) return false;
      state.threadTokens.set(key, { tid: thread.tid, site: item.site });
    }
  } else if (item.kind === "join-start") {
    if (item.status === "0" && (item.threadToken !== "0" || item.targetTid !== "0")) {
      thread.pendingJoins.push({ threadToken: item.threadToken, targetTid: safeNumber(item.targetTid), site: item.site });
    }
  } else if (item.kind === "join-end") {
    const targetTid = safeNumber(item.targetTid);
    const index = thread.pendingJoins.findIndex((entry) =>
      (item.threadToken !== "0" && entry.threadToken === item.threadToken) ||
      (item.threadToken === "0" && targetTid !== null && entry.targetTid === targetTid));
    if (index >= 0) thread.pendingJoins.splice(index, 1);
  } else if (item.kind === "thread-function-return") {
    if (thread.functionReturned || thread.pending || thread.release) return false;
    // Thread-local destructors can still run after the callback returns
    thread.functionReturned = true;
  }
  return true;
}

function observe(item: NativeObservation, state: NativeObservations,
  visit?: (item: NativeObservation, state: Readonly<NativeObservations>) => void, taintOnViolation = false): boolean {
  const pid = safeNumber(item.pid);
  const tid = safeNumber(item.tid);
  if (pid === null || tid === null) return false;
  const key = identity(pid, tid);
  let thread = state.threads.get(key);
  if (!thread) {
    thread = { pid, tid, sequence: 0n, pending: null, pendingJoins: [], functionReturned: false, release: null };
    state.threads.set(key, thread);
  }
  if (BigInt(item.seq) !== thread.sequence + 1n) return false;
  thread.sequence++;
  // Older journals can omit a release result before later same-thread activity
  if (thread.release && (item.kind === "lock-release-start" || item.kind === "lock-acquired" ||
      item.kind === "thread-function-return" || item.kind === "join-start")) {
    state.uncertainReleases.add(identity(pid, thread.release.lockId));
    thread.release = null;
  }
  const valid = "lockId" in item ? observeLock(item, thread, state, taintOnViolation) : observeThread(item, thread, state);
  if (valid) visit?.(item, state);
  return valid;
}

export function createNativeObservations(visit?: (item: NativeObservation, state: Readonly<NativeObservations>) => void,
  options?: { readonly taintOnLockViolation?: boolean }) {
  const state: NativeObservations = { locks: new Map(), threads: new Map(), threadTokens: new Map(), activeRanges: new Map(), uncertainReleases: new Set() };
  const taintOnViolation = options?.taintOnLockViolation ?? false;
  let seen = false;
  let valid = true;
  return {
    observe(item: NativeObservation): boolean {
      if (!valid) return false;
      seen = true;
      valid = observe(item, state, visit, taintOnViolation);
      return valid;
    },
    // Later records can change this live view
    view(): NativeObservations | null {
      if (!seen || !valid) return null;
      const uncertainReleases = new Set(state.uncertainReleases);
      // Keep incomplete releases out of ordering evidence even when a later
      // acquisition establishes the current owner for stopped-state analysis
      const hiddenOwners = new Set(state.uncertainReleases);
      for (const thread of state.threads.values()) if (thread.release) {
        const key = identity(thread.pid, thread.release.lockId);
        uncertainReleases.add(key);
        if (!thread.release.superseded) hiddenOwners.add(key);
      }
      if (!uncertainReleases.size) return state;
      const locks = new Map(state.locks);
      for (const key of hiddenOwners) {
        const lock = locks.get(key);
        if (lock) locks.set(key, { ...lock, owner: null, depth: 0 });
      }
      return { ...state, locks, uncertainReleases };
    },
  };
}

export function inspectNativeObservations(records: readonly NativeObservation[],
  visit?: (item: NativeObservation, state: Readonly<NativeObservations>) => void,
  options?: { readonly taintOnLockViolation?: boolean }): NativeObservations | null {
  const observations = createNativeObservations(visit, options);
  for (const item of records) if (!observations.observe(item)) return null;
  return observations.view();
}

export function parseNativeObservations(raw: string | NativeJournalChannel, sites: ReadonlySet<string>,
  visit?: (item: NativeObservation, state: Readonly<NativeObservations>) => void): NativeObservations | null {
  const decoded = typeof raw === "string" ? decodeNativeJournal(raw, sites, false) : decodeNativeChannel(raw, sites, false);
  return decoded.status === "valid" ? inspectNativeObservations(decoded.records, visit) : null;
}

// Count recorded blocking requests only when the journal resolves every operation.
// A completed history does not substitute for a stopped-state wait sample
export function completedLockRequests(journal: NativeJournal): number {
  if (journal.status !== "valid") return 0;
  let requests = 0;
  const attempts = new Set<string>();
  const observations = createNativeObservations();
  for (const item of journal.records) {
    if (!observations.observe(item)) return 0;
    if (item.kind === "lock-request") requests++;
    // The parser has already matched each result to its thread, site and lock.
    // EBUSY resolves a try-lock without creating a blocking wait
    if (item.kind === "lock-try-request") attempts.add(identity(Number(item.pid), item.tid));
    if (item.kind === "lock-acquired") attempts.delete(identity(Number(item.pid), item.tid));
    if (item.kind === "lock-failed" && (item.status !== "16" || !attempts.delete(identity(Number(item.pid), item.tid)))) return 0;
    if (item.kind === "lock-destroy-failed" || item.kind === "lock-release-failed") return 0;
  }
  const state = observations.view();
  if (!requests || !state || state.uncertainReleases.size) return 0;
  for (const thread of state.threads.values()) {
    if (thread.pending || thread.release || thread.pendingJoins.length) return 0;
  }
  for (const lock of state.locks.values()) if (lock.owner || lock.depth) return 0;
  return requests;
}
