// Validates retained native checks without constructing a replay event
// Matches each failure to its source site and native sequence candidates
// Separate evidence can survive a truncated replay preview

import { z } from "zod";
import { decodeCheckOperand } from "./check-sites";
import { freezeSnapshot } from "../trace/snapshot";
import { TraceError, type TraceBundle, type TraceEvent } from "../trace";
import { parseUnambiguousJson } from "../recording/input";
import { positiveU64DecimalSchema, u64DecimalSchema } from "../trace/primitives";

export const MAX_FAILED_CHECKS = 64;
export const FAILED_CHECK_LINE_BYTES = 512;
export const FAILED_CHECK_BYTES = MAX_FAILED_CHECKS * FAILED_CHECK_LINE_BYTES;

const u64 = u64DecimalSchema;
const nonzero = positiveU64DecimalSchema;
const rawCheck = z.strictObject({ kind: z.literal("check"), site: z.string().min(1).max(128),
  pid: nonzero.optional(), tid: nonzero, seq: nonzero, ns: u64, scope: u64, parent: u64,
  value: u64, extra: u64, observationOrder: nonzero });
export type RetainedFailedCheck = Readonly<Pick<z.infer<typeof rawCheck>, "site" | "pid" | "tid" | "seq" | "value" | "extra">>;

export function parseRawCheck(line: string): z.infer<typeof rawCheck> | null {
  try {
    const value = parseUnambiguousJson(line);
    const parsed = rawCheck.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const encoder = new TextEncoder();

function parseFailedCheck(line: string): RetainedFailedCheck | null {
  const parsed = parseRawCheck(line);
  if (!parsed || parsed.value === parsed.extra) return null;
  const { site, pid, tid, seq, value, extra } = parsed;
  return { site, ...(pid !== undefined ? { pid } : {}), tid, seq, value, extra };
}

function eventsByNativeSequence(timeline: TraceBundle): Map<string, TraceEvent[]> {
  const threads = new Map(timeline.threads.map(({ id, nativeId }) => [id, nativeId]));
  const events = new Map<string, TraceEvent[]>();
  for (const event of timeline.events) {
    const identity = `${threads.get(event.threadId)}:${event.sequence}`;
    const candidates = events.get(identity) ?? [];
    candidates.push(event);
    events.set(identity, candidates);
  }
  return events;
}

function matchesRetainedCheck(event: TraceEvent, check: RetainedFailedCheck): boolean {
  return event.kind === "check" && event.siteId === check.site && event.passed === false &&
    event.value === check.value && event.expected === check.extra;
}

export function additionalFailedChecks(text: string, timeline: TraceBundle, incomplete: boolean):
  Readonly<{ checks: readonly RetainedFailedCheck[]; unbound: boolean }> {
  if (!text) return { checks: [], unbound: false };
  const lines = text.split("\n");
  if (lines.pop() !== "" || lines.length > MAX_FAILED_CHECKS) throw new TraceError("Invalid retained failed check channel");
  const checks = new Map(timeline.siteMap.filter((site) => site.checkKind).map((site) => [site.id, site]));
  const events = eventsByNativeSequence(timeline);
  const seen = new Set<string>();
  const additional: RetainedFailedCheck[] = [];
  let unbound = false;
  for (const line of lines) {
    const raw = encoder.encode(line).length < FAILED_CHECK_LINE_BYTES ? parseFailedCheck(line) : null;
    if (!raw) throw new TraceError("Invalid retained failed check");
    // A thread and sequence alone cannot bind a supplemental row to the target
    if (raw.pid !== timeline.process.nativeId) { unbound = true; continue; }
    const identity = `${raw.tid}:${raw.seq}`;
    const site = checks.get(raw.site);
    const value = decodeCheckOperand(raw.value, site ? site.checkEncoding : undefined);
    const extra = decodeCheckOperand(raw.extra, site ? site.checkEncoding : undefined);
    if (!site || value === null || extra === null || seen.has(identity) ||
        (site.checkKind === "predicate" && (value !== "0" || extra !== "1"))) {
      throw new TraceError("Invalid retained failed check");
    }
    const check = { ...raw, value, extra };
    seen.add(identity);
    const candidates = events.get(identity) ?? [];
    if (candidates.length === 0) {
      if (!incomplete) throw new TraceError("Retained failed check outside a complete timeline");
      additional.push(check);
    } else if (!candidates.every((event) => matchesRetainedCheck(event, check))) {
      throw new TraceError(candidates.length > 1 ? "Retained failed check has ambiguous native thread identity"
        : "Retained failed check contradicts the timeline");
    }
    // Matching failures are already represented. Reused native IDs still do
    // not identify which occurrence produced the retained channel record.
  }
  freezeSnapshot(additional);
  return Object.freeze({ checks: additional, unbound });
}
