// Assembles a generic native recording
// Combines source snapshots, events and capture coverage
// Carries source maps and compiler inventory into the envelope

import { canonicalSiteMap, sha256 } from "../../../src/core/trace";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { bundleFromTables } from "../bundle";
import type { RunResult } from "../supervisor";
import type { GenericResult } from "./model";
import { hasCLineRemap } from "./source/edits";
import { compilerSites } from "../llvm-observer/inventory";
import { compilerSiteId, type CompilerInventory } from "../../../src/core/capture/compiler-inventory";

export interface RecordedSource { id: string; text: string; file: string | null }

export async function genericBundle(adapted: GenericResult, runId: string, submitted: string, toolchain: string, result: RunResult,
  extraSources: RecordedSource[], compilerInventory?: CompilerInventory): Promise<Pick<NativeRecordingBundle, "timeline" | "sourceFiles" | "sourceMaps" | "compilerInventory">> {
  const snapshots: RecordedSource[] = [
    { id: "original", text: adapted.source.original, file: null },
    ...extraSources,
  ];
  if (submitted !== adapted.source.original) snapshots.push({ id: "submitted", text: submitted, file: null });
  const sources = await Promise.all(snapshots.map(async ({ id, text }) => ({ id, text, sha256: await sha256(text) })));
  const sourceFiles = snapshots.flatMap(({ id, file, text }) => file === null || (id === "c" && hasCLineRemap(text)) ? [] : [{ file, sourceId: id }]);
  const { callables, resources } = adapted.metadata;
  const siteMap = compilerInventory ? [...adapted.metadata.siteMap, ...compilerSites(adapted, compilerInventory)] : adapted.metadata.siteMap;
  const tables = { sources, siteMap, callables, resources, siteById: new Map(siteMap.map((site) => [site.id, site])),
    siteMapHash: await sha256(canonicalSiteMap(siteMap)), resourceInstances: resources.map((resource) => ({ id: `instance-${resource.id}`, resourceId: resource.id, address: null })) };
  const compilerSitesById = new Map(compilerInventory?.sites.map((site) => [compilerSiteId(site), site]));
  const timeline = bundleFromTables(tables, runId, toolchain, result,
    { expectedParticipants: null, inferBarrierRelations: false, compilerSites: compilerSitesById });
  timeline.instrumentation = { ...timeline.instrumentation, name: compilerInventory ? "compiler-native-probes" : "syntax-native-probes", version: "1" };
  const memorySites = siteMap.filter((site) => ["scalar read", "scalar write", "atomic read", "atomic write", "atomic compare-exchange",
    "atomic exchange", "atomic fetch-add", "atomic fetch-or"].includes(site.label)).length;
  timeline.coverage.memory = {
    status: timeline.supervisor.completeness === "complete" ? "enabled" : "incomplete",
    instrumentedSites: memorySites,
  };
  // The lock identity registry can itself introduce synchronization between threads
  const lockNote = adapted.locks.sites.some((site) => !site.kind.startsWith("barrier-"))
    ? ["The lock journal uses a registry mutex that can affect scheduling and ThreadSanitizer results"] : [];
  const focused = compilerInventory?.skipped.some((site) => site.reason === "not-selected") ?? false;
  timeline.coverage.notes = [timeline.coverage.notes, ...lockNote,
    focused ? "Focused capture intentionally excluded source operations; excluded sites are listed in compiler coverage" :
    compilerInventory ? "Compiler observations cover source-located scalar instructions on registered threads; skipped operations are retained" :
      "Direct fields, arrays, volatile and compound operations may be unobserved",
    ...adapted.diagnostics].join("; ").slice(0, 512);
  if (!compilerInventory && !siteMap.some((site) => !site.checkUnsupported)) {
    timeline.instrumentation.name = "sanitizer-only";
    timeline.recorder = { name: "process-supervisor", version: "1" };
    timeline.coverage = { eventKinds: [], notes: ["ThreadSanitizer only; source-operation events were not collected", ...adapted.diagnostics].join("; ").slice(0, 512),
      memory: { status: "disabled", instrumentedSites: 0 } };
    timeline.supervisor.reason = "No source probes were installed; retained process output and sanitizer diagnostics remain available";
  }
  const sourceMaps = extraSources.flatMap(({ id }) => {
    const spans = id === "c" || id === "rust" ? adapted.sourceMaps?.[id] : undefined;
    return spans?.length ? [{ sourceId: id, spans }] : [];
  });
  return { timeline, sourceFiles, ...(sourceMaps.length ? { sourceMaps } : {}), ...(compilerInventory ? { compilerInventory } : {}) };
}
