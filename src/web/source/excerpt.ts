// Reads the recorded source span without copying an entire function into a label
import type { TraceBundle } from "../../core/trace";
import { isWrappedSite } from "../../core/trace/site-id";
import { splitsUnicodeCharacter } from "../../core/text";

export function siteExcerpt(bundle: TraceBundle, site: TraceBundle["siteMap"][number]): string {
  if (isWrappedSite(site.id)) return `Runtime interposition (${site.label})`;
  const { sourceId, range } = site.original ?? site;
  const text = bundle.sources.find((source) => source.id === sourceId)?.text;
  if (!text) return "";
  // A single-character location needs line context, including a two-unit Unicode character
  const code = text.codePointAt(range.start);
  const characterLength = code !== undefined && code > 0xffff ? 2 : 1;
  if (range.end - range.start <= characterLength) {
    let start = Math.max(0, range.start - 120);
    let end = Math.min(text.length, range.start + 120);
    // Do not cut through a character at either bounded edge
    if (splitsUnicodeCharacter(text, start)) start++;
    if (splitsUnicodeCharacter(text, end)) end--;
    const before = text.slice(start, range.start);
    const after = text.slice(range.start, end);
    return (before.slice(before.lastIndexOf("\n") + 1) + after.split("\n", 1)[0]).trim();
  }
  let end = Math.min(range.end, range.start + 240);
  if (splitsUnicodeCharacter(text, end)) end--;
  return text.slice(range.start, end).trim().replace(/\s+/g, " ");
}
