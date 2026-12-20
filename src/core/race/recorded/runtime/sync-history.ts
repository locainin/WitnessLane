// Reconstructs read/write lock transfers and one-time publication from successful calls
import { compilerSiteId, type CompilerInventory, type CompilerSite } from "../../../capture/compiler-inventory";
import { decodeRawEventsChannel } from "../../../recording/input";
import type { RawCaptureChannels } from "../../../recording/native";
import type { ValidatedTrace } from "../../../trace";
import { clockPrecedes, type EventClock } from "../../native/coherence";
import { pushMap } from "./clock-graph";

type Marker = Extract<CompilerSite, { kind: "sync" }>;
type Edge = [string, string];
export interface SyncStep {
  readonly id: string;
  readonly thread: string;
  readonly address: string;
  readonly language: Marker["language"];
  readonly operation: Marker["operation"];
}

// Only the callback publishes. A successful return on another thread can
// precede the return on the owner, but cannot precede the callback's exit
function publication(steps: SyncStep[]): Edge[] {
  const [init, ...calls] = steps;
  if (init?.operation !== "publish" || calls.some(s => s.operation !== "once") ||
      !calls.some(s => s.thread === init.thread)) return [];
  return calls.filter(s => s.thread !== init.thread).map(s => [init.id, s.id]);
}

function transfers(steps: SyncStep[]): Edge[] {
  const edges: Edge[] = [];
  const readers = new Set<string>();
  const releases = new Set<string>();
  const pending = new Set<string>();
  let writer: string | undefined;
  let published: string | undefined;
  for (const { operation, id, thread, language } of steps) {
    if (operation === "unlock-end") {
      if (!pending.delete(thread)) return [];
      continue;
    }
    if (pending.has(thread)) return [];
    if (operation === "unlock") {
      if (writer === thread) {
        writer = undefined;
        published = id;
      } else if (readers.delete(thread)) {
        releases.add(id);
      } else return [];
      // The next owner may acquire before pthread_rwlock_unlock returns
      if (language === "c") pending.add(thread);
      continue;
    }
    if (writer || readers.has(thread)) return [];
    if (operation === "write") {
      if (readers.size) return [];
      for (const previous of releases) edges.push([previous, id]);
      releases.clear();
      writer = thread;
    } else if (operation === "read") {
      readers.add(thread);
    } else return [];
    // Concurrent readers never inherit one another's clocks
    if (published) edges.push([published, id]);
  }
  return pending.size || writer || readers.size ? [] : edges;
}

export function syncHandoffs(steps: SyncStep[], clocks?: ReadonlyMap<string, EventClock>): Edge[] {
  const histories = new Map<string, SyncStep[]>();
  for (const step of steps) {
    // Failed calls publish no address and cannot confirm a pending unlock
    if (step.address !== "0") pushMap(histories, step.language + ":" + step.address, step);
  }
  const edges: Edge[] = [];
  for (const history of histories.values()) {
    const first = history[0]!;
    if (first.language === "rust") {
      // Match a single shared borrow using only pre-existing clocks. Stack
      // address reuse outside the scope must not establish a handoff
      const last = history.at(-1)!;
      const begin = clocks?.get(first.id), end = clocks?.get(last.id);
      if (first.operation !== "borrow-begin" || last.operation !== "borrow-end" ||
          first.thread !== last.thread || !begin || !end) continue;
      const uses = history.slice(1, -1);
      if (!uses.every(s => {
        const tick = clocks?.get(s.id);
        return tick && clockPrecedes(begin, tick) && clockPrecedes(tick, end);
      })) continue;
      edges.push(...transfers(uses));
    } else if (first.operation === "publish") edges.push(...publication(history));
    else edges.push(...transfers(history));
  }
  return edges;
}

// The runtime graph already checked the raw records against the timeline.
// Use their pipe order inside each lock, never the viewer's timestamp order
export function recordedSyncSteps(trace: ValidatedTrace, inventory: CompilerInventory,
  channel: RawCaptureChannels["events"]): SyncStep[] {
  const sites = new Map(inventory.sites.filter(s => s.kind === "sync").map(s => [compilerSiteId(s), s]));
  const threads = new Map(trace.bundle.threads.map(t => [t.id, t.nativeId]));
  const markers = new Map<string, SyncStep>();
  for (const event of trace.bundle.events) {
    const site = sites.get(event.siteId ?? "");
    if (site && event.kind === "pointervalue" && event.value) {
      markers.set(threads.get(event.threadId) + ":" + event.sequence, { id: event.id, thread: event.threadId,
        address: event.value, language: site.language, operation: site.operation });
    }
  }
  const steps: SyncStep[] = [];
  for (const row of decodeRawEventsChannel(channel) ?? []) {
    if (!row || typeof row !== "object" || !("tid" in row) || !("seq" in row)) return [];
    const key = `${row.tid}:${row.seq}`;
    const step = markers.get(key);
    if (step) steps.push(step);
  }
  return steps.length === markers.size ? steps : [];
}
