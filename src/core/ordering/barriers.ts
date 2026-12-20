// Groups retained barrier observations into bounded candidate rounds
// Checks lifetime markers against the original event stream
// Keeps ordering unqualified without complete call observation

import { z } from "zod";
import { BarrierObservationSchema, type TraceEvent, type ValidatedTrace } from "../trace";
import type { RawCaptureChannels } from "../recording/native";
import { freezeSnapshot } from "../trace/snapshot";
import { decodeRawEventsChannel } from "../recording/input";

export interface NativeBarrierCandidate {
  readonly lifetime: string;
  readonly observedRound: number;
  readonly participants: number;
  readonly arrivals: readonly string[];
  readonly departures: readonly string[];
}

export interface NativeBarrierCandidates {
  readonly status: "incomplete" | "not-run";
  readonly candidates: readonly NativeBarrierCandidate[];
  readonly reason: string;
  readonly historyValid: boolean;
}

const rawEvent = z.object({ pid: z.string(), tid: z.string(), seq: z.string(), kind: z.string(), site: z.string().nullable(),
  barrier: BarrierObservationSchema.optional() });

function rawMatches(trace: ValidatedTrace, raw: RawCaptureChannels["events"]): boolean {
  const rows = decodeRawEventsChannel(raw);
  if (!rows) return false;
  const threads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  if (new Set(threads.values()).size !== threads.size) return false;
  const events = new Map(trace.bundle.events.map((event) => [`${threads.get(event.threadId)}:${event.sequence}`, event]));
  if (events.size !== trace.bundle.events.length) return false;
  const seen = new Set<string>();
  for (const row of rows) {
    const parsed = rawEvent.safeParse(row);
    if (!parsed.success) return false;
    const item = parsed.data;
    const key = `${item.tid}:${item.seq}`;
    const event = events.get(key);
    if (!event || seen.has(key) || item.pid !== trace.bundle.process.nativeId ||
        item.kind !== event.kind || item.site !== event.siteId) return false;
    if (!!event.barrier !== !!item.barrier || (event.barrier && item.barrier &&
      (event.barrier.address !== item.barrier.address || event.barrier.participants !== item.barrier.participants ||
       event.barrier.status !== item.barrier.status || event.barrier.lifetime !== item.barrier.lifetime ||
       event.barrier.ordinal !== item.barrier.ordinal))) return false;
    seen.add(key);
  }
  return seen.size === events.size;
}

interface Round {
  readonly index: number;
  readonly arrivals: TraceEvent[];
  readonly departures: TraceEvent[];
}

interface Lifetime {
  readonly id: string;
  readonly address: string;
  readonly participants: number;
  active: boolean;
  round: Round;
  readonly pending: Map<string, { arrival: TraceEvent; round: Round }>;
}

export function nativeBarrierCandidates(trace: ValidatedTrace, channels: RawCaptureChannels | undefined): NativeBarrierCandidates {
  const finish = (value: NativeBarrierCandidates): NativeBarrierCandidates => { freezeSnapshot(value); return value; };
  const incomplete = (reason: string): NativeBarrierCandidates => finish({ status: "incomplete", candidates: [], reason, historyValid: false });
  const events = trace.bundle.events.filter((event) => event.barrier);
  if (!events.length) return finish({ status: "not-run", candidates: [], reason: "No barrier operations were retained.", historyValid: false });
  if (!channels || channels.events.truncated || channels.native.truncated || trace.hasRepresentedEvidenceLoss ||
      trace.bundle.supervisor.completeness !== "complete") return incomplete("Barrier event retention is incomplete.");
  if (!rawMatches(trace, channels.events)) return incomplete("Barrier events do not match the retained raw channel.");
  const starts = new Map<string, TraceEvent>();
  const ends = new Map<string, TraceEvent>();
  for (const event of trace.orderedEvents) {
    if (!starts.has(event.threadId)) starts.set(event.threadId, event);
    ends.set(event.threadId, event);
  }
  for (const thread of trace.bundle.threads) {
    if (starts.get(thread.id)?.kind !== "threadstart" || ends.get(thread.id)?.kind !== "threadend") {
      return incomplete("A barrier participant has no complete thread lifetime.");
    }
  }
  if (events.some((event) => !event.barrier?.ordinal)) {
    return incomplete("A barrier lifetime or operation marker is unavailable.");
  }
  const sorted = [...events].sort((first, second) => BigInt(first.barrier!.ordinal!) < BigInt(second.barrier!.ordinal!) ? -1 :
    BigInt(first.barrier!.ordinal!) > BigInt(second.barrier!.ordinal!) ? 1 : 0);
  const lifetimes = new Map<string, Lifetime>();
  const addresses = new Set<string>();
  const sequences = new Map<string, bigint>();
  const candidates: NativeBarrierCandidate[] = [];
  for (const [index, event] of sorted.entries()) {
    const barrier = event.barrier!;
    if (BigInt(barrier.ordinal!) !== BigInt(index + 1) || BigInt(event.sequence) <= (sequences.get(event.threadId) ?? 0n)) {
      return incomplete("Barrier markers are missing, duplicated, or contradict thread order.");
    }
    sequences.set(event.threadId, BigInt(event.sequence));
    // Only validated Rust waits carry an ordinal without a pthread lifetime
    const borrowed = !barrier.lifetime;
    const key = barrier.lifetime ?? `rust:${barrier.address}`;
    let state = lifetimes.get(key);
    if (event.kind === "barrierinit" || (borrowed && !state && event.kind === "barrierarrive")) {
      const participants = Number(barrier.participants);
      if (state || addresses.has(barrier.address) || (!borrowed && barrier.status !== "0") ||
          !Number.isInteger(participants) || participants < (borrowed ? 1 : 2) || participants > 64) {
        return incomplete("A barrier initialization is unqualified or contradictory.");
      }
      state = { id: barrier.lifetime ?? `rust:${barrier.ordinal}`, address: barrier.address, participants,
        active: true, round: { index: 1, arrivals: [], departures: [] }, pending: new Map() };
      lifetimes.set(key, state);
      addresses.add(barrier.address);
      if (!borrowed) continue;
    }
    if (!state || !state.active || state.address !== barrier.address) return incomplete("A barrier lifetime is missing or reused.");
    if (event.kind === "barrierarrive") {
      if (borrowed && Number(barrier.participants) !== state.participants) return incomplete("Rust barrier wait counts disagree.");
      if (state.pending.has(event.threadId)) return incomplete("A thread entered a barrier twice before returning.");
      if (state.round.arrivals.length === state.participants) {
        // A return seals this cohort. Earlier arrivals alone cannot identify the participants
        if (!state.round.departures.length) return incomplete("Barrier cohorts overlap before a return establishes the earlier round.");
        state.round = { index: state.round.index + 1, arrivals: [], departures: [] };
      }
      state.round.arrivals.push(event);
      state.pending.set(event.threadId, { arrival: event, round: state.round });
    } else if (event.kind === "barrierleave") {
      const operation = state.pending.get(event.threadId);
      if (!operation || operation.arrival.siteId !== event.siteId || operation.round.arrivals.length !== state.participants ||
          !["0", "-1"].includes(barrier.status ?? "")) return incomplete("A barrier completion is missing or contradictory.");
      // A slow return belongs to the round this thread entered, even after another thread re-enters
      const round = operation.round;
      state.pending.delete(event.threadId);
      round.departures.push(event);
      if (round.departures.length === state.participants) {
        if (round.departures.filter((item) => item.barrier?.status === "-1").length !== 1) {
          return incomplete("A barrier round has no unique serial return.");
        }
        candidates.push({ lifetime: state.id, observedRound: round.index, participants: state.participants,
          arrivals: round.arrivals.map((item) => item.id), departures: round.departures.map((item) => item.id) });
      }
      // After the last borrow returns, a new barrier can occupy the same storage
      if (borrowed && !state.pending.size) {
        lifetimes.delete(key);
        addresses.delete(state.address);
      }
    } else if (event.kind === "barrierdestroy") {
      if (barrier.status !== "0" || state.pending.size) return incomplete("A barrier destruction is unqualified.");
      state.active = false;
      addresses.delete(state.address);
    } else return incomplete("An unexpected barrier operation was retained.");
  }
  if ([...lifetimes.values()].some((state) => state.pending.size)) return incomplete("A barrier round did not complete.");
  // A consistent retained history does not by itself prove complete call coverage
  return finish({ status: "incomplete", candidates, historyValid: true,
    reason: `Observed ${candidates.length} completed barrier round(s). Barrier call coverage is not certified.` });
}
