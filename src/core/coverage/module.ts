// Connects recorded loader calls with their source sites
// Keeps missing producer participation separate from heap findings

import { compilerSiteId } from "../capture/compiler-inventory";
import type { NativeRecordingBundle } from "../recording/native";
import type { TraceEvent, ValidatedTrace } from "../trace";
import { decodeRawEventsChannel } from "../recording/input";

export interface ModuleCoverageGap { reason: string; sourceSiteIds: string[]; verifiedSuccessfulLoad: boolean }

type LoaderCall = { siteId: string; operation: "dlopen" | "dlmopen" | "dynamic loader"; namespace?: string;
  result: "handle" | "null" | "unknown"; verified: boolean };

function rawModuleEvents(evidence: NativeRecordingBundle | undefined): Map<string, unknown> | null {
  const raw = evidence?.rawChannels?.events;
  if (!evidence?.compilerObserver || !raw || raw.truncated) return null;
  if (!raw.text) return new Map();
  const rows = decodeRawEventsChannel(raw);
  if (!rows) return null;
  const records = new Map<string, unknown>();
  for (const record of rows) {
    if (!record || typeof record !== "object" || !("tid" in record) || !("seq" in record) ||
        typeof record.tid !== "string" || typeof record.seq !== "string") return null;
    const key = `${record.tid}:${record.seq}`;
    if (records.has(key)) return null;
    records.set(key, record);
  }
  return records;
}

function matchesRaw(event: TraceEvent, nativeId: string | undefined, raw: ReadonlyMap<string, unknown> | null,
  processId: string): boolean {
  if (!nativeId || !raw || !event.moduleLoad) return false;
  const record = raw.get(`${nativeId}:${event.sequence}`);
  if (!record || typeof record !== "object" || !("kind" in record) || !("site" in record) ||
      !("value" in record) || !("extra" in record)) return false;
  const phase = event.moduleLoad.phase === "attempt" ? "0" : "1";
  const value = event.moduleLoad.phase === "attempt" && event.moduleLoad.namespace !== undefined
    ? BigInt.asUintN(64, BigInt(event.moduleLoad.namespace)).toString()
    : event.moduleLoad.phase === "result" && event.moduleLoad.succeeded ? "1" : "0";
  return record.kind === "callsite" && record.site === event.siteId && record.extra === phase && record.value === value &&
    "pid" in record && record.pid === processId;
}

export function moduleCoverage(trace: ValidatedTrace, evidence?: NativeRecordingBundle): ModuleCoverageGap | null {
  const compilerSites = new Map(evidence?.compilerInventory?.sites.map((site) => [compilerSiteId(site), site]));
  if (!trace.orderedEvents.some((event) => {
    if (event.moduleLoad) return true;
    const site = event.siteId === null ? undefined : compilerSites.get(event.siteId);
    return event.kind === "callsite" && site?.kind === "callsite" && (site.callee === "dlopen" || site.callee === "dlmopen");
  })) return null;
  const nativeThreads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  const raw = rawModuleEvents(evidence);
  const calls: LoaderCall[] = [];
  const pending = new Map<string, LoaderCall[]>();
  const previous = new Map<string, bigint>();
  for (const event of trace.orderedEvents) {
    const sequence = BigInt(event.sequence);
    const prior = previous.get(event.threadId);
    previous.set(event.threadId, sequence);
    if (prior !== undefined && sequence !== prior + 1n) pending.delete(event.threadId);
    if (!event.siteId || event.kind !== "callsite") continue;
    const site = compilerSites.get(event.siteId);
    if (event.moduleLoad) {
      const verified = site?.kind === "module-load" && matchesRaw(event, nativeThreads.get(event.threadId), raw,
        trace.bundle.process.nativeId);
      const operation = site?.kind === "module-load" ? site.operation ?? "dlopen" : "dynamic loader";
      const stack = pending.get(event.threadId) ?? [];
      pending.set(event.threadId, stack);
      if (event.moduleLoad.phase === "attempt") {
        const call: LoaderCall = { siteId: event.siteId, operation, result: "unknown", verified,
          ...(event.moduleLoad.namespace === undefined ? {} : { namespace: event.moduleLoad.namespace }) };
        calls.push(call);
        stack.push(call);
      } else {
        const call = stack.at(-1);
        if (call?.siteId === event.siteId) {
          stack.pop();
          call.result = event.moduleLoad.succeeded ? "handle" : "null";
          call.verified &&= verified;
        } else {
          // An unmatched return breaks pending calls on the same thread
          pending.delete(event.threadId);
          calls.push({ siteId: event.siteId, operation, result: "unknown", verified: false });
        }
      }
    } else if (site?.kind === "callsite" && (site.callee === "dlopen" || site.callee === "dlmopen")) {
      // Older inventories can identify a named call but not its implementation
      calls.push({ siteId: event.siteId, operation: site.callee, result: "unknown", verified: false });
    }
  }
  if (!calls.length) return null;
  const call = calls.find((item) => item.verified && item.result === "handle") ??
    calls.find((item) => item.verified && item.result === "null") ?? calls[0]!;
  const sourceSiteIds = [...new Set([call.siteId, ...calls.map(({ siteId }) => siteId)])].slice(0, 3);
  const namespace = call.namespace === undefined ? "" : ` with namespace request ${call.namespace}`;
  const result = call.verified && call.result === "handle" ? `A recorded ${call.operation} call${namespace} returned a handle.`
    : call.verified && call.result === "null" ? `A recorded ${call.operation} call${namespace} returned no handle.`
    : `A call to ${call.operation} is reported, but its outcome is not verified.`;
  return { reason: `${result} Dynamic module participation in the recorder is not established; heap, memory, and synchronization operations may be unobserved.`,
    sourceSiteIds, verifiedSuccessfulLoad: call.verified && call.result === "handle" };
}
