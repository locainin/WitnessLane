// Associates retained accesses with compiler-proven static storage
// Requires the original process and raw observations to match the timeline
// Keeps dynamic, thread-local, aliased, and contradictory storage unqualified

import { z } from "zod";
import { CompilerInventorySchema, compilerSiteId, type CompilerInventory } from "../../capture/compiler-inventory";
import { cThreadCustody } from "../../thread/native/custody";
import { nativeAccessEvidence } from "../../evidence/native-access-context";
import { onlyScopeStackDrops, processBoundaryCoverageGap, supervisedLaunchClosed } from "../../coverage/process-boundary";
import { raceCoverageCandidateGap } from "./coverage";
import type { NativeRecordingBundle } from "../../recording/native";
import type { ValidatedTrace } from "../../trace";
import { decodeRawEventsChannel, parseUnambiguousJson } from "../../recording/input";

const rawEvent = z.object({ pid: z.string(), tid: z.string(), seq: z.string(), kind: z.string(),
  site: z.string().nullable(), value: z.string().nullable(), extra: z.string() });

interface StorageGroup {
  readonly id: string;
  readonly base: bigint;
  readonly end: bigint;
  readonly events: string[];
}

// A recorded address corroborates a compiler identity; it never creates one
export function qualifiedStaticStorage(trace: ValidatedTrace, evidence?: NativeRecordingBundle): ReadonlyMap<string, string> {
  if (processBoundaryCoverageGap(evidence, trace) && !supervisedLaunchClosed(evidence, trace)) return new Map();
  return recordedStaticStorageCandidate(trace, evidence);
}

// This replay checks the retained storage facts without establishing process custody
export function recordedStaticStorageCandidate(trace: ValidatedTrace, evidence?: NativeRecordingBundle): ReadonlyMap<string, string> {
  const empty = new Map<string, string>();
  const raw = evidence?.rawChannels?.events;
  const scopeDropsOnly = onlyScopeStackDrops(trace, evidence);
  if (!evidence?.compilerObserver || !evidence.compilerInventory || !raw || raw.truncated ||
      (!scopeDropsOnly && (trace.hasRepresentedEvidenceLoss || trace.bundle.supervisor.completeness !== "complete")) ||
      evidence.timeline.runId !== trace.bundle.runId || evidence.timeline.process.nativeId !== trace.bundle.process.nativeId ||
      evidence.timeline.instrumentation.siteMapHash !== trace.bundle.instrumentation.siteMapHash) return empty;
  let inventory: CompilerInventory;
  if (evidence.compilerInventory.cThreadCustody) {
    const custody = cThreadCustody(trace, evidence.rawChannels, evidence);
    if (!custody) return empty;
    inventory = custody.inventory;
  } else {
    const parsed = CompilerInventorySchema.safeParse(evidence.compilerInventory);
    if (!parsed.success || !parsed.data.closedThreadProfile || !parsed.data.libcThreadProfile || evidence.captureOptions?.focus ||
        evidence.observationProfile !== "observe" || trace.bundle.supervisor.termination !== "exited" ||
        raceCoverageCandidateGap(trace, parsed.data, "closed-c") || !nativeAccessEvidence(trace, evidence.rawChannels, evidence)?.rootLibcProvider) return empty;
    inventory = parsed.data;
  }
  // Each accepted profile proves that the static mapping survives the execution
  return staticStorageCandidates(trace, inventory, raw);
}

// These address matches are candidates until the caller proves process custody
export function staticStorageCandidates(trace: ValidatedTrace, inventory: CompilerInventory, rawSource: string | { readonly text: string }): ReadonlyMap<string, string> {
  const empty = new Map<string, string>();
  let rows: readonly unknown[] | null;
  if (typeof rawSource === "string") {
    if (!rawSource.endsWith("\n")) return empty;
    const parsed: unknown[] = [];
    try {
      for (const line of rawSource.slice(0, -1).split("\n")) parsed.push(parseUnambiguousJson(line));
    } catch { return empty; }
    rows = parsed;
  } else {
    rows = decodeRawEventsChannel(rawSource);
    if (!rows) return empty;
  }
  const sites = new Map(inventory.sites.map((site) => [compilerSiteId(site), site]));
  const nativeThreads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  if (new Set(nativeThreads.values()).size !== nativeThreads.size) return empty;
  const events = new Map(trace.bundle.events.map((event) => [`${nativeThreads.get(event.threadId)}:${event.sequence}`, event]));
  if (events.size !== trace.bundle.events.length) return empty;
  const seen = new Set<string>();
  const groups = new Map<string, StorageGroup>();
  const byLanguageSymbol = new Map<string, { base: bigint; end: bigint }>();
  for (let i = 0; i < rows.length; i++) {
    const parsed = rawEvent.safeParse(rows[i]);
      if (!parsed.success || parsed.data.pid !== trace.bundle.process.nativeId) return empty;
      const item = parsed.data;
      const key = `${item.tid}:${item.seq}`;
      const event = events.get(key);
      if (!event || seen.has(key) || event.kind !== item.kind || event.siteId !== item.site) return empty;
      seen.add(key);
      if (!event.memory || !event.siteId) continue;
      if (event.memory.address !== item.extra || event.value !== item.value) return empty;
      const site = sites.get(event.siteId);
      if (!site || !("storage" in site) || !site.storage) continue;
      if (site.kind !== event.kind || site.widthBytes !== event.memory.widthBytes ||
          event.memory.atomicity !== (site.atomic ? "atomic" : "non-atomic")) return empty;
      const address = BigInt(event.memory.address);
      const offset = BigInt(site.storage.offsetBytes);
      const size = BigInt(site.storage.sizeBytes);
      if (address < offset) return empty;
      const base = address - offset;
      const end = base + size;
      if (end > 1n << 64n) return empty;
      const langSymbol = JSON.stringify([item.pid, site.language, site.storage.symbol]);
      const previous = byLanguageSymbol.get(langSymbol);
      if (previous && (previous.base !== base || previous.end !== end)) return empty;
      byLanguageSymbol.set(langSymbol, { base, end });
      // Share one identity when C and Rust bind the exact same linked symbol and address range
      const identity = JSON.stringify([trace.bundle.runId, item.pid, site.storage.symbol, base.toString(), end.toString()]);
      const existing = groups.get(identity);
      const group = existing ?? { id: identity, base, end, events: [] };
      group.events.push(event.id);
      groups.set(identity, group);
  }
  if (seen.size !== events.size) return empty;
  const ordered = [...groups.values()].sort((first, second) => first.base < second.base ? -1 : first.base > second.base ? 1 : 0);
  let end = 0n;
  for (const group of ordered) {
    if (group.base < end) return empty;
    end = group.end;
  }
  const result = new Map<string, string>();
  for (const group of ordered) for (const event of group.events) result.set(event, group.id);
  return result;
}
