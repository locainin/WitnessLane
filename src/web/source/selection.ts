// Selects display context without changing recorded source ranges
import { compilerSiteId, compilerSkippedSiteId, isCompilerSiteId, isPthreadBarrierOperation, isPthreadOperation,
  isRustAllocatorOperation, isRustIndirectCall, isRustMutexOperation, type CompilerInventory } from "../../core/capture/compiler-inventory";
import type { SourceRange } from "../../core/source/protocol";

type CompilerSourceSites = ReadonlyMap<string, "point" | "authored-range">;

export function compilerSourceSites(inventory?: CompilerInventory): CompilerSourceSites {
  const sites = new Map<string, "point" | "authored-range">();
  for (const site of inventory?.sites ?? []) {
    // Closed mutex bindings carry a separately validated authored syntax range
    const authored = site.kind === "pthread" &&
      !!(site.closedUnlockSite || site.closedLockSite || site.closedInitSite || site.closedDestroySite);
    sites.set(compilerSiteId(site), authored ? "authored-range" : "point");
  }
  for (const [index, site] of (inventory?.skipped ?? []).entries()) {
    if (isPthreadOperation(site.operation) || isPthreadBarrierOperation(site.operation) || isRustMutexOperation(site.operation) ||
        isRustIndirectCall(site.operation) || isRustAllocatorOperation(site.operation)) {
      sites.set(compilerSkippedSiteId(site, index), "point");
    }
  }
  return sites;
}

export function compilerPoint(sites: CompilerSourceSites, siteId: string, original: boolean): boolean {
  const precision = sites.get(siteId);
  if (precision !== undefined) return !original || precision !== "authored-range";
  // Older recordings may omit the inventory that explains a reserved compiler-style site
  return isCompilerSiteId(siteId) || /^g-[cr]-(?:pthread|heap)-skip-(?:0|[1-9][0-9]*)$/.test(siteId);
}

export function sourceSelection(text: string, range: SourceRange, point: boolean): {
  range: SourceRange; anchor: number; point: boolean;
} {
  const codePoint = text.codePointAt(range.start);
  const characterWidth = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
  const locationOnly = range.end - range.start <= characterWidth;
  if (!point && !locationOnly) return { range, anchor: range.start, point };
  // A compiler point or lone glyph identifies a location, not a useful source expression
  const start = range.start === 0 ? 0 : text.lastIndexOf("\n", range.start - 1) + 1;
  const next = text.indexOf("\n", range.start);
  const end = next < 0 ? text.length : next;
  return { range: { start, end, startLine: range.startLine, endLine: range.startLine }, anchor: range.start, point: true };
}
