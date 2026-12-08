// Stores a compact ordering picture for qualified independent race findings
// Every cross-thread arrow retains the journal handoffs that prove its path

import { z } from "zod";
import { analyzeNativeRaces } from "../native/analyze";
import { clockPrecedes, nativeRaceOrder } from "../native/order";
import { racePairOverlap } from "../native/pairs";
import { nativeRaceInputSchema, type NativeAccess, type NativeRaceEvent, type NativeRaceInput } from "../native/model";
import { recordedNativeRaceModel, recordedNativeRaceModelCandidate } from "./native-model";
import type { NativeThreadHandoff } from "../../thread/native/handoffs";
import type { NativeRecordingBundle } from "../../recording/native";
import type { ValidatedTrace } from "../../trace";

const id = z.string().min(1).max(128);
const decimal = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const reference = z.strictObject({ tid: decimal, seq: decimal, observationOrder: decimal, site: id });
const handoff = z.strictObject({ kind: z.enum(["create", "join"]), pid: decimal, token: decimal, before: reference, after: reference,
  libcThreadProvider: z.literal("glibc").optional() });
const node = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("access"), eventId: id }),
  z.strictObject({ kind: z.literal("handoff"), handoff: z.number().int().min(0).max(127) }),
]);
const edge = z.strictObject({ from: z.number().int().min(0).max(4), to: z.number().int().min(0).max(4),
  via: z.array(z.number().int().min(0).max(127)).max(128) });
const explanation = z.strictObject({ firstEventId: id, secondEventId: id, nodes: z.array(node).max(5), edges: z.array(edge).max(8) });
export const RaceOrderingSchema = z.strictObject({ version: z.literal(1), handoffs: z.array(handoff).max(128),
  findings: z.array(explanation).min(1).max(32) });
export type RaceOrdering = z.infer<typeof RaceOrderingSchema>;

type Create = Extract<NativeRaceEvent, { kind: "thread-create" }>;
type Join = Extract<NativeRaceEvent, { kind: "thread-join" }>;
type LocalNode = { kind: "access"; event: NativeAccess } | { kind: "handoff"; handoff: NativeThreadHandoff };
interface LocalEdge { readonly from: number; readonly to: number; readonly via: readonly NativeThreadHandoff[] }
interface Graph {
  readonly events: ReadonlyMap<string, NativeRaceEvent>;
  readonly creates: ReadonlyMap<string, Create>;
  readonly handoffs: ReadonlyMap<string, NativeThreadHandoff>;
  readonly crossings: ReadonlyMap<string, NativeThreadHandoff>;
  readonly edges: ReadonlyMap<string, ReadonlySet<string>>;
}

const pair = (first: string, second: string): string => JSON.stringify([first, second]);
const handoffKey = (item: NativeThreadHandoff): string => `${item.kind}:${item.pid}:${item.token}`;

function graph(input: NativeRaceInput, handoffs: readonly NativeThreadHandoff[], edges: ReadonlyMap<string, ReadonlySet<string>>): Graph {
  const events = new Map(input.events.map((event) => [event.id, event]));
  const starts = new Map(input.events.filter((event) => event.kind === "thread-start").map((event) => [event.thread, event.id]));
  const ends = new Map(input.events.filter((event) => event.kind === "thread-end").map((event) => [event.thread, event.id]));
  const creates = new Map<string, Create>();
  const byId = new Map(handoffs.map((item) => [`wl-${item.kind}-${item.token}`, item]));
  const crossings = new Map<string, NativeThreadHandoff>();
  for (const event of input.events) {
    if (event.kind !== "thread-create" && event.kind !== "thread-join") continue;
    const item = byId.get(event.id);
    if (!item) continue;
    if (event.kind === "thread-create") {
      creates.set(event.target, event);
      const start = starts.get(event.target);
      if (start) crossings.set(pair(event.id, start), item);
    } else {
      const end = ends.get(event.target);
      if (end) crossings.set(pair(end, event.id), item);
    }
  }
  return { events, creates, handoffs: byId, crossings, edges };
}

function ancestry(thread: string, creates: ReadonlyMap<string, Create>): string[] {
  const result = [thread];
  while (creates.has(thread) && result.length <= 64) {
    thread = creates.get(thread)!.thread;
    if (result.includes(thread)) return [];
    result.push(thread);
  }
  return result;
}

// Paths follow the same qualified graph used for the race clocks
function path(graph: Graph, from: string, to: string): NativeThreadHandoff[] | null {
  const previous = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  for (let index = 0; index < queue.length && !previous.has(to); index++) {
    const current = queue[index]!;
    for (const next of graph.edges.get(current) ?? []) {
      if (previous.has(next)) continue;
      previous.set(next, current);
      queue.push(next);
    }
  }
  if (!previous.has(to)) return null;
  const crossings: NativeThreadHandoff[] = [];
  for (let current = to; current !== from;) {
    const before = previous.get(current)!;
    if (before === null) return null;
    const item = graph.crossings.get(pair(before, current));
    if (!item && graph.events.get(before)?.thread !== graph.events.get(current)?.thread) return null;
    if (item) crossings.push(item);
    current = before;
  }
  return crossings.reverse();
}

function explain(graph: Graph, firstId: string, secondId: string): { nodes: LocalNode[]; edges: LocalEdge[] } | null {
  const first = graph.events.get(firstId);
  const second = graph.events.get(secondId);
  if (first?.kind !== "access" || second?.kind !== "access") return null;
  const left = ancestry(first.thread, graph.creates);
  const right = ancestry(second.thread, graph.creates);
  const ancestor = left.find((thread) => right.includes(thread));
  if (!ancestor) return null;
  const branch = (chain: string[]): Create | undefined => {
    const index = chain.indexOf(ancestor);
    return index > 0 ? graph.creates.get(chain[index - 1]!) : undefined;
  };
  const branches = [branch(left), branch(right)];
  const forks = [...new Map(branches.filter((item): item is Create => item !== undefined).map((item) => [item.id, item])).values()];
  const landmarks: (Create | NativeAccess | Join)[] = [...forks];
  if (first.thread === ancestor) landmarks.push(first);
  if (second.thread === ancestor) landmarks.push(second);
  const latest = landmarks.reduce((max, item) => BigInt(item.sequence) > max ? BigInt(item.sequence) : max, 0n);
  // The first returning branch gives useful context without expanding later joins
  const joins = [...graph.events.values()].filter((event): event is Join => event.kind === "thread-join" && event.thread === ancestor &&
    forks.some((fork) => fork.target === event.target) && BigInt(event.sequence) > latest);
  joins.sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1);
  if (joins[0]) landmarks.push(joins[0]);
  landmarks.sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1);

  const nodes: LocalNode[] = [{ kind: "access", event: first }, { kind: "access", event: second }];
  const indices = new Map([[first.id, 0], [second.id, 1]]);
  for (const event of landmarks) {
    if (event.kind === "access") continue;
    const item = graph.handoffs.get(event.id);
    if (!item) return null;
    indices.set(event.id, nodes.length);
    nodes.push({ kind: "handoff", handoff: item });
  }
  const edges: LocalEdge[] = [];
  for (let index = 1; index < landmarks.length; index++) {
    edges.push({ from: indices.get(landmarks[index - 1]!.id)!, to: indices.get(landmarks[index]!.id)!, via: [] });
  }
  for (const [index, access] of [first, second].entries()) {
    const fork = branches[index];
    if (!fork) continue;
    const via = path(graph, fork.id, access.id);
    if (!via?.length) return null;
    edges.push({ from: indices.get(fork.id)!, to: indices.get(access.id)!, via });
    const join = joins[0];
    if (join?.target === fork.target) {
      const returned = path(graph, access.id, join.id);
      if (!returned?.length) return null;
      edges.push({ from: indices.get(access.id)!, to: indices.get(join.id)!, via: returned });
    }
  }
  return { nodes, edges };
}

type FindingIds = { readonly firstEventId: string; readonly secondEventId: string };

function composeOrdering(qualified: Graph, findings: readonly FindingIds[]): RaceOrdering | undefined {
  const stored: RaceOrdering = { version: 1, handoffs: [], findings: [] };
  const indices = new Map<string, number>();
  for (const finding of findings.slice(0, 32)) {
    const result = explain(qualified, finding.firstEventId, finding.secondEventId);
    if (!result || result.nodes.length > 5 || result.edges.length > 8 || result.edges.some(({ via }) => via.length > 128)) continue;
    const used = [...result.nodes.flatMap((item) => item.kind === "handoff" ? [item.handoff] : []), ...result.edges.flatMap(({ via }) => via)];
    const missing = new Map(used.filter((item) => !indices.has(handoffKey(item))).map((item) => [handoffKey(item), item]));
    if (stored.handoffs.length + missing.size > 128) continue;
    for (const [key, item] of missing) {
      indices.set(key, stored.handoffs.length);
      stored.handoffs.push({ ...item, before: { ...item.before }, after: { ...item.after } });
    }
    const index = (item: NativeThreadHandoff): number => indices.get(handoffKey(item))!;
    stored.findings.push({ firstEventId: finding.firstEventId, secondEventId: finding.secondEventId,
      nodes: result.nodes.map((item) => item.kind === "access" ? { kind: "access", eventId: item.event.id }
        : { kind: "handoff", handoff: index(item.handoff) }),
      edges: result.edges.map(({ from, to, via }) => ({ from, to, via: via.map(index) })) });
  }
  return stored.findings.length ? stored : undefined;
}

export function buildRaceOrdering(trace: ValidatedTrace, evidence?: NativeRecordingBundle): RaceOrdering | undefined {
  const model = recordedNativeRaceModel(trace, evidence);
  if (!model || "coverageGap" in model) return undefined;
  return raceOrderingCandidate(model.input, model.handoffs);
}

// An ordering picture is only a candidate before the model has custody
export function raceOrderingCandidate(input: NativeRaceInput, handoffs: readonly NativeThreadHandoff[]): RaceOrdering | undefined {
  const races = analyzeNativeRaces(input);
  if (!races.findings.length) return undefined;
  const order = nativeRaceOrder(input);
  if (order.status !== "ready") return undefined;
  return composeOrdering(graph(input, handoffs, order.edges), races.findings);
}

export function validRaceOrdering(trace: ValidatedTrace, evidence: NativeRecordingBundle, attachment: RaceOrdering): boolean {
  return matchesRaceOrdering(recordedNativeRaceModel(trace, evidence), attachment);
}

// A matched candidate is retained for diagnosis, never as an ordering proof
export function validRaceOrderingCandidate(trace: ValidatedTrace, evidence: NativeRecordingBundle, attachment: RaceOrdering): boolean {
  return matchesRaceOrdering(recordedNativeRaceModelCandidate(trace, evidence), attachment);
}

function matchesRaceOrdering(model: ReturnType<typeof recordedNativeRaceModel>, attachment: RaceOrdering): boolean {
  if (!model || "coverageGap" in model) return false;
  const input = nativeRaceInputSchema.safeParse(model.input);
  if (!input.success || Object.values(input.data.coverage).some((complete) => !complete)) return false;
  const order = nativeRaceOrder(input.data);
  if (order.status !== "ready") return false;
  const qualified = graph(input.data, model.handoffs, order.edges);
  let previous: FindingIds | undefined;
  for (const finding of attachment.findings) {
    const { firstEventId, secondEventId } = finding;
    const first = qualified.events.get(firstEventId);
    const second = qualified.events.get(secondEventId);
    if (firstEventId >= secondEventId || (previous && (previous.firstEventId > firstEventId ||
        (previous.firstEventId === firstEventId && previous.secondEventId >= secondEventId))) ||
        first?.kind !== "access" || second?.kind !== "access" || !racePairOverlap(first, second) ||
        clockPrecedes(order.clocks.get(first.id)!, order.clocks.get(second.id)!) ||
        clockPrecedes(order.clocks.get(second.id)!, order.clocks.get(first.id)!)) return false;
    previous = finding;
  }
  // Rebuild only the named, independently checked witnesses at import
  return JSON.stringify(attachment) === JSON.stringify(composeOrdering(qualified, attachment.findings));
}
