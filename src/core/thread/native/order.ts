// Maps qualified native thread handoffs onto retained timeline observations
// Keeps parent journal positions when no timeline event falls between operations
// Retains the original journal references with each resulting edge

import { journalReplayOrders, nativeAccessEvidence, observationBoundary } from "../../evidence/native-access-context";
import { decodeNativeJournal } from "../../journal/records";
import { qualifiedThreadCallSites } from "../../capture/compiler-inventory";
import { cThreadCustody } from "./custody";
import { nativeThreadHandoffs, type NativeThreadHandoff, type NativeThreadReference } from "./handoffs";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../../recording/native";
import type { ValidatedTrace } from "../../trace";

export interface NativeThreadJournalAnchor {
  readonly kind: "native-thread-journal";
  readonly id: string;
  readonly pid: string;
  readonly threadId: string;
  readonly operation: "create" | "join";
  readonly reference: NativeThreadReference;
}

interface ThreadLink { readonly beforeId: string; readonly afterId: string }
interface HandoffLink extends ThreadLink { readonly handoff: NativeThreadHandoff }
interface NativeThreadOrdering {
  readonly anchors: readonly NativeThreadJournalAnchor[];
  readonly handoffs: readonly HandoffLink[];
  readonly threadLinks: readonly ThreadLink[];
}
interface Candidate { readonly id: string; readonly order: bigint }

export function nativeThreadOrdering(trace: ValidatedTrace, channels: RawCaptureChannels | undefined,
  recording?: NativeRecordingBundle, options?: { readonly includePrivateJoins?: boolean }): NativeThreadOrdering {
  const empty: NativeThreadOrdering = { anchors: [], handoffs: [], threadLinks: [] };
  const envelope = recording ?? ("envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined);
  const inventory = envelope?.compilerInventory;
  const signaledIntact = !!options?.includePrivateJoins && !!channels &&
    trace.bundle.supervisor.termination === "signaled" &&
    !channels.native.truncated && !channels.events.truncated;
  if (!channels || !inventory || !envelope?.compilerObserver || envelope.observationProfile !== "observe" ||
      envelope.timeline.runId !== trace.bundle.runId || envelope.timeline.process.nativeId !== trace.bundle.process.nativeId ||
      envelope.timeline.instrumentation.siteMapHash !== trace.bundle.instrumentation.siteMapHash ||
      (trace.bundle.supervisor.completeness !== "complete" && !signaledIntact)) return empty;
  const evidence = nativeAccessEvidence(trace, channels, envelope);
  let observationOrders = evidence?.observationOrders;
  if (!observationOrders && signaledIntact) {
    const decoded = decodeNativeJournal(channels.native.text, new Set(trace.bundle.siteMap.map(({ id }) => id)), channels.native.truncated);
    if (decoded.status !== "invalid") observationOrders = journalReplayOrders(trace, channels, decoded.records) ?? undefined;
  }
  if (!observationOrders) return empty;
  const custody = evidence ? cThreadCustody(trace, channels, envelope, evidence) : null;
  const checkedSites = custody?.callSites ??
    (inventory.cThreadHandoffSites && qualifiedThreadCallSites(trace.bundle, inventory.cThreadHandoffSites));
  // A closed C profile excludes unobserved joins and detach calls
  const hasWrapThreads = trace.bundle.siteMap.some((site) => site.id === "wl-wrap-thread-create");
  const closedProvider = !!evidence && inventory.closedThreadProfile && inventory.libcThreadProfile && evidence.rootLibcProvider &&
    trace.bundle.supervisor.termination === "exited" && trace.bundle.sources.some((source) => source.id === "c") &&
    !trace.bundle.sources.some((source) => source.id === "rust");
  const qualifiedJoins = closedProvider || !!custody || hasWrapThreads ||
    (!!options?.includePrivateJoins && !!inventory.cJoinHandleCustody && !!checkedSites?.size);
  if (!qualifiedJoins && !checkedSites?.size) return empty;
  const qualified = nativeThreadHandoffs(channels.native, new Set(trace.bundle.siteMap.map(({ id }) => id)),
    trace.bundle.process.nativeId, channels.native.truncated, qualifiedJoins ? "all" : "creates", signaledIntact);
  if (qualified.status !== "qualified") return empty;
  // The create wrapper binds the native handle to the child that supplied this token
  const verifiedCreates = new Set(qualified.edges.filter((handoff) => handoff.kind === "create" &&
    (closedProvider ||
      (handoff.libcThreadProvider === "glibc" &&
        (checkedSites?.get(handoff.before.site) === "create" || hasWrapThreads))))
    .map((handoff) => handoff.token));
  const nativeIds = new Map(trace.bundle.threads.map(({ id, nativeId }) => [id, nativeId]));
  const threadIds = new Map(trace.bundle.threads.map(({ id, nativeId }) => [nativeId, id]));
  const candidates = new Map<string, Candidate[]>();
  const threadEnds = new Map<string, Candidate>();
  const usedIds = new Set(trace.orderedEvents.map(({ id }) => id));
  for (const event of trace.orderedEvents) {
    // Provenance rows explain pointer evidence but are not application operations
    if (event.kind === "provenance") continue;
    const tid = nativeIds.get(event.threadId);
    const order = observationOrders.get(event.id);
    if (!tid || order === undefined) return empty;
    const list = candidates.get(tid) ?? [];
    list.push({ id: event.id, order });
    candidates.set(tid, list);
    if (event.kind === "threadend") threadEnds.set(tid, { id: event.id, order });
  }
  for (const list of candidates.values()) list.sort((first, second) => first.order < second.order ? -1 : first.order > second.order ? 1 : 0);
  const anchors: NativeThreadJournalAnchor[] = [];
  const handoffs: HandoffLink[] = [];
  const byThread = new Map<string, NativeThreadJournalAnchor[]>();
  let nextId = 0;
  for (const handoff of qualified.edges) {
    const join = handoff.kind === "join";
    const reference = join ? handoff.after : handoff.before;
    if (!verifiedCreates.has(handoff.token)) continue;
    // Custody-qualified joins also need the exact call and its provider receipt
    const wrappedJoin = hasWrapThreads && (
      (handoff.libcThreadProvider === "glibc" && reference.site === "wl-wrap-thread-join") ||
      reference.site.startsWith("r-thread-scope-"));
    if (join && (!qualifiedJoins || (!closedProvider && !wrappedJoin &&
        (handoff.libcThreadProvider !== "glibc" || checkedSites?.get(reference.site) !== "join")))) continue;
    const child = join ? handoff.before : handoff.after;
    // A retained thread end includes observed work after the start routine returned
    const observed = join ? threadEnds.get(child.tid) ?? observationBoundary(candidates.get(child.tid) ?? [], BigInt(child.observationOrder), true)
      : observationBoundary(candidates.get(child.tid) ?? [], BigInt(child.observationOrder), false);
    const threadId = threadIds.get(reference.tid);
    if (!observed || !threadId) continue;
    let id: string;
    do { id = `native-thread-anchor-${++nextId}`; } while (usedIds.has(id));
    usedIds.add(id);
    const anchor: NativeThreadJournalAnchor = { kind: "native-thread-journal", id, pid: handoff.pid, threadId,
      operation: handoff.kind, reference };
    anchors.push(anchor);
    const list = byThread.get(reference.tid) ?? [];
    list.push(anchor);
    byThread.set(reference.tid, list);
    handoffs.push(join ? { beforeId: observed.id, afterId: id, handoff } : { beforeId: id, afterId: observed.id, handoff });
  }
  const threadLinks: ThreadLink[] = [];
  for (const [tid, list] of byThread) {
    list.sort((first, second) => BigInt(first.reference.observationOrder) < BigInt(second.reference.observationOrder) ? -1 : 1);
    for (const [index, anchor] of list.entries()) {
      const order = BigInt(anchor.reference.observationOrder);
      const before = observationBoundary(candidates.get(tid) ?? [], order, true);
      const after = observationBoundary(candidates.get(tid) ?? [], order, false);
      if (before) threadLinks.push({ beforeId: before.id, afterId: anchor.id });
      if (after) threadLinks.push({ beforeId: anchor.id, afterId: after.id });
      const previous = list[index - 1];
      if (previous) threadLinks.push({ beforeId: previous.id, afterId: anchor.id });
    }
  }
  return { anchors, handoffs, threadLinks };
}
