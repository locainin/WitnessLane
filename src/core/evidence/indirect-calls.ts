// Verifies that indirect target bits match their retained native observations
// Does not infer a symbol, module, or completed call from the address

import type { ValidatedTrace } from "../trace";
import { parseUnambiguousJson } from "../recording/input";

export function validIndirectCallRaw(trace: ValidatedTrace, raw: string | undefined): boolean {
  const events = trace.bundle.events.filter((event) => event.indirectCall);
  if (!events.length) return true;
  if (raw === undefined) return false;
  const threads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  const expected = new Map(events.map((event) => [`${threads.get(event.threadId)}:${event.sequence}`, event]));
  if (expected.size !== events.length) return false;
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let item: unknown;
    try { item = parseUnambiguousJson(line); }
    catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!item || typeof item !== "object" || !("tid" in item) || !("seq" in item) ||
        typeof item.tid !== "string" || typeof item.seq !== "string") continue;
    const key = `${item.tid}:${item.seq}`;
    const event = expected.get(key);
    if (!event) continue;
    if (seen.has(key) || !("kind" in item) || !("site" in item) || !("pid" in item) ||
        !("value" in item) || !("extra" in item) || item.kind !== "callsite" || item.site !== event.siteId ||
        item.pid !== trace.bundle.process.nativeId || item.extra !== "0" || item.value !== event.indirectCall?.target) return false;
    seen.add(key);
  }
  return seen.size === expected.size;
}
