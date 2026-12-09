// Evaluates recorded memory accesses across C, Rust, and mixed executions using a unified runtime vector-clock graph
// Models thread create/join, C pthread and Rust std::sync::Mutex handoffs, barriers, and release/acquire atomics
// Separates heap allocation generations so address reuse cannot produce false-positive race findings

import { decodeNativeChannel } from "../../journal/records";
import { journalReplayOrders, nativeAccessEvidence } from "../../evidence/native-access-context";
import { onlyScopeStackDrops } from "../../authority";
import { clockPrecedes } from "../native/coherence";
import type { NativeRaceFinding } from "../native/model";
import { forEachRacePair, racePairOverlap } from "../native/pairs";
import type { NativeRecordingBundle } from "../../recording/native";
import type { ValidatedTrace } from "../../trace";
import { HB_ATOMIC_FIXPOINT_ROUNDS } from "../../limits";
import { addEdge, buildRuntimeGraph, computeClocks, computePrefixCutoffNs } from "./runtime/clock-graph";
import { addBarrierSyncEdges, addMutexSyncEdges, addThreadSyncEdges, collectSyncObjectRanges } from "./runtime/sync-edges";
import { inferAtomicSyncEdges } from "./runtime/atomic-sync";
import { collectRuntimeAccesses } from "./runtime/storage-access";

const MAX_FINDINGS = 1024;

export interface RuntimeRaceResult {
  readonly findings: readonly NativeRaceFinding[];
  readonly evaluatedPairs: number;
  readonly reason: string;
}

export function analyzeRuntimeDataRaces(
  trace: ValidatedTrace,
  evidence: NativeRecordingBundle | undefined,
): RuntimeRaceResult | null {
  const channels = evidence?.rawChannels;
  const inventory = evidence?.compilerInventory;
  const hasWrapThreads = trace.bundle.siteMap.some((site) => site.id === "wl-wrap-thread-create");
  const scopeDropsOnly = onlyScopeStackDrops(trace, evidence);
  const eventsPrefixTruncated = !!channels?.events.truncated && !channels.native.truncated &&
    (trace.bundle.coverage.memory?.droppedEvents ?? 0) === 0;

  if (!evidence || !channels || !evidence.compilerObserver || evidence.observationProfile !== "observe" ||
      !hasWrapThreads || evidence.processBoundaryMarker?.observed ||
      evidence.captureOptions?.focus ||
      channels.native.truncated ||
      trace.bundle.supervisor.termination === "timeout" ||
      trace.orderedEvents.some((event) => event.moduleLoad !== undefined) ||
      (!eventsPrefixTruncated && !scopeDropsOnly &&
        (trace.hasRepresentedEvidenceLoss || trace.bundle.supervisor.completeness !== "complete"))) {
    return null;
  }

  // Stay strictly conservative whenever unmodeled synchronization primitives were skipped by the compiler
  if (inventory?.skipped.some((site) =>
      site.operation === "atomic-fence" ||
      site.operation === "rust-condvar-wait" ||
      site.reason === "unsupported-order" ||
      (site.reason !== "not-selected" &&
        (site.operation === "atomic-rmw" || site.operation === "compare-exchange")))) {
    return null;
  }

  // Even when the events channel truncated at the byte cap, never ignore recorded native/memory drops
  if (eventsPrefixTruncated && trace.orderedEvents.some((event) =>
      event.kind === "status" && event.status !== null && /dropped records:\s*[1-9]/.test(event.status))) {
    return null;
  }

  const sites = new Set(trace.bundle.siteMap.map(({ id }) => id));
  const journal = decodeNativeChannel(channels.native, sites, false);
  if (journal.status !== "valid") return null;
  const observationOrders =
    (!eventsPrefixTruncated ? nativeAccessEvidence(trace, channels, evidence)?.observationOrders : undefined) ??
    journalReplayOrders(trace, channels, journal.records);
  if (!observationOrders) return null;

  const graph = buildRuntimeGraph(trace, journal.records, observationOrders);
  if (!graph) return null;

  const syncObjectRanges = collectSyncObjectRanges(trace, journal.records, graph);
  if (!addThreadSyncEdges(trace, journal.records, graph)) return null;
  if (!addMutexSyncEdges(journal.records, graph)) return null;
  if (!addBarrierSyncEdges(trace, channels, graph)) return null;

  // Pass 1: base vector clocks from thread, mutex, and barrier synchronization
  const baseClocks = computeClocks(graph.nodes, graph.threadIndex, graph.edges);
  if (!baseClocks) return null;

  // Pass 2+: iterate sound atomic release -> acquire inference to a bounded fixpoint (fail closed on cycles)
  let clocks = baseClocks;
  const inferredAtomics = new Set<string>();
  for (let round = 0; round < HB_ATOMIC_FIXPOINT_ROUNDS; round++) {
    const atomicEdges = inferAtomicSyncEdges(trace, clocks, eventsPrefixTruncated);
    if (!atomicEdges) return null;
    let added = 0;
    for (const [src, dst] of atomicEdges) {
      const key = `${src}->${dst}`;
      if (inferredAtomics.has(key)) continue;
      inferredAtomics.add(key);
      addEdge(graph.edges, src, dst);
      added++;
    }
    if (added === 0) break;
    const updated = computeClocks(graph.nodes, graph.threadIndex, graph.edges);
    if (!updated) return null;
    clocks = updated;
  }

  const prefixCutoffNs = eventsPrefixTruncated ? computePrefixCutoffNs(trace, graph.threadNodes) : null;
  if (prefixCutoffNs === undefined) return null;

  const accesses = collectRuntimeAccesses(trace, clocks, syncObjectRanges, prefixCutoffNs);
  if (accesses.length < 2) {
    return { findings: [], evaluatedPairs: 0, reason: "Unified runtime vector-clock analysis found no conflicting pairs." };
  }

  const findings: NativeRaceFinding[] = [];
  const seenSitePairs = new Set<string>();
  let evaluatedPairs = 0;
  const completed = forEachRacePair(accesses, (left, right) => {
    const first = left.id < right.id ? left : right;
    const second = left.id < right.id ? right : left;
    const firstClock = clocks.get(first.id)!;
    const secondClock = clocks.get(second.id)!;
    evaluatedPairs++;
    if (clockPrecedes(firstClock, secondClock) || clockPrecedes(secondClock, firstClock)) return true;
    const pairKey = first.site <= second.site ? `${first.site}|${second.site}` : `${second.site}|${first.site}`;
    if (seenSitePairs.has(pairKey)) return true;
    const range = racePairOverlap(first, second);
    if (!range) return true;
    seenSitePairs.add(pairKey);
    if (findings.length >= MAX_FINDINGS) return false;
    findings.push({
      engine: "witnesslane-native-reference",
      runId: trace.bundle.runId,
      processInstance: trace.bundle.process.id,
      firstEventId: first.id,
      secondEventId: second.id,
      storage: first.storage!,
      overlapStart: range.start.toString(),
      overlapEnd: range.end.toString(),
      firstSite: first.site,
      secondSite: second.site,
    });
    return true;
  });

  // Never report a clean/zero-finding result when the scanner hit its candidate or work budget
  if (!completed && findings.length === 0) return null;

  findings.sort((a, b) => (a.firstEventId < b.firstEventId ? -1 : a.firstEventId > b.firstEventId ? 1 :
    a.secondEventId < b.secondEventId ? -1 : a.secondEventId > b.secondEventId ? 1 : 0));

  return {
    findings,
    evaluatedPairs,
    reason: findings.length
      ? "Unified runtime vector-clock race analysis proved an unordered conflicting access pair."
      : "Unified runtime vector-clock race analysis evaluated observed accesses without finding an unordered conflict.",
  };
}
