// Matches compiler handoffs to their generated and original C call sites

import { z } from "zod";
import { changesCTokenBoundaries } from "../units";
import { compilerLocations } from "../../trace/location";
import type { TraceBundle } from "../../trace";

export const cThreadHandoffSites = z.array(z.discriminatedUnion("operation", [
  z.strictObject({ siteId: z.string().max(63).regex(/^c-thread-create-(0|[1-9][0-9]*)$/),
    operation: z.literal("create"), line: z.number().int().positive(), column: z.number().int().positive() }),
  z.strictObject({ siteId: z.string().max(63).regex(/^c-join-(0|[1-9][0-9]*)$/),
    operation: z.literal("join"), line: z.number().int().positive(), column: z.number().int().positive() }),
])).min(1).max(4096);

function startsWithCCall(text: string, name: string): boolean {
  if (!text.startsWith(name)) return false;
  let offset = name.length;
  while (offset < text.length) {
    if (text[offset] === "(") return true;
    if (" \t\n\v\f".includes(text[offset]!)) { offset++; continue; }
    const line = text.startsWith("//", offset);
    if (!line && !text.startsWith("/*", offset)) return false;
    const end = text.indexOf(line ? "\n" : "*/", offset + 2);
    if (end < 0) return false;
    const next = end + (line ? 1 : 2);
    // Preprocessing can extend or close a comment before tokenization
    const comment = text.slice(offset, next);
    if (comment.includes("\r") || changesCTokenBoundaries(comment)) return false;
    offset = next;
  }
  return false;
}

// Bind each compiler call to its exact generated source operation
export function qualifiedThreadCallSites(timeline: Pick<TraceBundle, "sources" | "siteMap">,
  input: readonly z.infer<typeof cThreadHandoffSites>[number][]): ReadonlyMap<string, "create" | "join"> | null {
  const parsed = cThreadHandoffSites.safeParse(input);
  const sources = timeline.sources.filter(({ id }) => id === "c");
  const originals = timeline.sources.filter(({ id }) => id === "original");
  const sites = new Map(timeline.siteMap.map((site) => [site.id, site]));
  if (!parsed.success || sources.length !== 1 || originals.length !== 1 || sites.size !== timeline.siteMap.length) return null;
  const source = sources[0]!;
  const original = originals[0]!;
  const locations = compilerLocations(source.text);
  const result = new Map<string, "create" | "join">();
  for (const handoff of parsed.data) {
    const site = sites.get(handoff.siteId);
    const location = locations.at(handoff.line, handoff.column);
    const label = handoff.operation === "create" ? "thread-create" : "join";
    if (!site || !location || site.language !== "c" || site.sourceId !== "c" || site.label !== label ||
        !site.original || site.original.sourceId !== "original" || location.start !== site.range.start ||
        location.end > site.range.end || !startsWithCCall(source.text.slice(site.range.start, site.range.end), `witness_thread_${handoff.operation}`) ||
        handoff.siteId !== `c-${label}-${site.original.range.start}` ||
        !startsWithCCall(original.text.slice(site.original.range.start, site.original.range.end), `pthread_${handoff.operation}`) ||
        result.has(handoff.siteId)) return null;
    result.set(handoff.siteId, handoff.operation);
  }
  return result;
}
