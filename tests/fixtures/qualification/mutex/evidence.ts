// Shares copied source boundaries and provider receipts between mutex checks

import type { RecordedSourceMap } from "../../../../src/core/recording/native";
import type { ValidatedTrace } from "../../../../src/core/trace";
import { decodeRawRows } from "../../../../src/core/recording/raw-rows";

export function mappedBoundary(offset: number, original: number, map: RecordedSourceMap): boolean {
  let left = 0;
  let right = map.spans.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (map.spans[middle]!.generatedStart <= offset) left = middle + 1;
    else right = middle;
  }
  // A shared boundary must map to the same original position from both spans
  const candidates = [map.spans[left - 1], map.spans[left - 2]].flatMap((span) => span !== undefined &&
    span.generatedStart <= offset && offset <= span.generatedStart + span.length
    ? [span.originalStart + offset - span.generatedStart] : []);
  return candidates.length > 0 && candidates.every((candidate) => candidate === original);
}

// The root receipt binds every checked libc symbol to one loaded ELF build
export function providerReceipt(trace: ValidatedTrace, raw: string): { readonly buildId: string;
  readonly cThreadCustody: boolean } | null {
  if (!raw.includes("libcThreadProviderBuildId") && !raw.includes("\\u")) return null;
  const decoded = decodeRawRows(raw, "complete");
  if (decoded.mode !== "complete") return null;
  let receipt: { readonly buildId: string; readonly cThreadCustody: boolean } | null = null;
  for (const value of decoded.rows) {
    if (!value || typeof value !== "object" || !("libcThreadProviderBuildId" in value)) continue;
    if (receipt !== null || !("kind" in value) || value.kind !== "threadstart" ||
        !("pid" in value) || value.pid !== trace.bundle.process.nativeId || !("tid" in value) || value.tid !== value.pid ||
        !("seq" in value) || value.seq !== "1" || !("observationOrder" in value) || value.observationOrder !== "1" ||
        !("libcThreadProvider" in value) || value.libcThreadProvider !== "glibc" ||
        ("cThreadCustodyProvider" in value && value.cThreadCustodyProvider !== "glibc") ||
        typeof value.libcThreadProviderBuildId !== "string" || !/^(?:[0-9a-f]{2}){16,64}$/.test(value.libcThreadProviderBuildId)) return null;
    receipt = { buildId: value.libcThreadProviderBuildId,
      cThreadCustody: "cThreadCustodyProvider" in value && value.cThreadCustodyProvider === "glibc" };
  }
  return receipt;
}
