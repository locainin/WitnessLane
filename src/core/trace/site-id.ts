// Classifies site identifiers by origin so UI and analysis never sniff raw prefixes inline

export type SiteOrigin = "compiler" | "link-wrap" | "runtime";

const WRAPPED_PREFIX = "wl-wrap-";
const WRAPPED_HEAP_PREFIX = "wl-wrap-heap-";

export function isWrappedSite(siteId: string | null | undefined): boolean {
  return typeof siteId === "string" && siteId.startsWith(WRAPPED_PREFIX);
}

export function isWrappedHeapSite(siteId: string | null | undefined): boolean {
  return typeof siteId === "string" && siteId.startsWith(WRAPPED_HEAP_PREFIX);
}

export function siteOrigin(siteId: string | null | undefined): SiteOrigin {
  if (isWrappedSite(siteId)) return "link-wrap";
  if (typeof siteId === "string" && (siteId.startsWith("g-c-") || siteId.startsWith("g-r-"))) return "compiler";
  return "runtime";
}
