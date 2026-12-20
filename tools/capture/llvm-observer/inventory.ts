// Reads and validates the compiler observer inventory
// Associates emitted operations with recorded source sites
// Keeps skipped operations visible in capture coverage

import { compilerLocations, lineAt, lineOffsets } from "../../../src/core/trace/location";
import { isWrappedSite } from "../../../src/core/trace/site-id";
import type { TraceBundle } from "../../../src/core/trace";
import { CompilerInventorySchema, CThreadCustodySchema, RustPthreadCustodyProfileSchema, compilerSiteId, compilerSiteLabel, compilerSkippedSiteId, isPthreadBarrierOperation, isPthreadOperation, isRustAllocatorOperation, isRustIndirectCall, isRustMutexOperation,
  validCompilerSiteId, type CompilerInventory } from "../../../src/core/capture/compiler-inventory";
import type { GenericResult, Language } from "../generic/model";
import { hasCLineRemap } from "../generic/source/edits";
import { PROCESS_PROVIDER_PROFILE_SHA256 } from "../../../src/core/capture/process-provider-obligation";
import { z } from "zod";
import { parseUnambiguousJson } from "../../../src/core/recording/input";

// Only complete metadata lines from the controlled compiler pass are accepted
export function compilerInventory(output: string, expected: Language, expectedProcessSummary?: string): CompilerInventory {
  if (new TextEncoder().encode(output).length > 2_097_152 || (output && !output.endsWith("\n"))) {
    throw new Error("Compiler inventory is incomplete or too large");
  }
  const sites: unknown[] = [];
  const skipped: unknown[] = [];
  const assertions: unknown[] = [];
  const threadHandoffs: unknown[] = [];
  const providerObligations: unknown[] = [];
  let rustAllocator = false;
  let providerSummary = false;
  let providerIncomplete = false;
  let providerRowsClosed = false;
  let processBoundaryProfile: 1 | 2 | undefined;
  const incompleteSchema = z.strictObject({
    version: z.literal(1),
    summarySha256: z.literal(PROCESS_PROVIDER_PROFILE_SHA256),
    reason: z.string().min(1).max(512),
  });
  const profile: Pick<CompilerInventory, "closedThreadProfile" | "libcThreadProfile" | "rustPthreadCustodyProfile" | "cThreadCustody" | "cJoinHandleCustody"> = {};
  for (const line of output.split("\n")) {
    if ((providerSummary || providerIncomplete) && line) throw new Error("Process provider summary must be last");
    if (line.startsWith("WL_PROCESS_PROVIDER_OBLIGATION ")) {
      if (providerRowsClosed || expected !== "c" || expectedProcessSummary !== PROCESS_PROVIDER_PROFILE_SHA256 || providerObligations.length >= 4096) {
        throw new Error("Invalid process provider obligation");
      }
      const value = line.slice("WL_PROCESS_PROVIDER_OBLIGATION ".length);
      const obligation: unknown = JSON.parse(value);
      if (JSON.stringify(obligation) !== value) throw new Error("Invalid process provider obligation encoding");
      providerObligations.push(obligation);
      continue;
    }
    if (line.trim()) providerRowsClosed = true;
    if (line.startsWith("WL_PROCESS_PROVIDER_SUMMARY")) {
      const exact = `WL_PROCESS_PROVIDER_SUMMARY ${JSON.stringify({ version: 1, summarySha256: expectedProcessSummary, obligations: providerObligations.length })}`;
      if (providerSummary || providerIncomplete || expected !== "c" || expectedProcessSummary !== PROCESS_PROVIDER_PROFILE_SHA256 || line !== exact) {
        throw new Error("Invalid process provider summary");
      }
      providerSummary = true;
      continue;
    }
    if (line.startsWith("WL_PROCESS_PROVIDER_INCOMPLETE ")) {
      if (providerSummary || providerIncomplete || expected !== "c" || expectedProcessSummary !== PROCESS_PROVIDER_PROFILE_SHA256 ||
          providerObligations.length > 0 || processBoundaryProfile !== undefined) {
        throw new Error("Invalid process provider summary");
      }
      const value = line.slice("WL_PROCESS_PROVIDER_INCOMPLETE ".length);
      const parsed: unknown = JSON.parse(value);
      if (JSON.stringify(parsed) !== value) throw new Error("Invalid process provider summary");
      incompleteSchema.parse(parsed);
      providerIncomplete = true;
      continue;
    }
    if (line.startsWith("WL_SITE ")) sites.push(parseUnambiguousJson(line.slice(8)));
    else if (line.startsWith("WL_SKIP ")) skipped.push(parseUnambiguousJson(line.slice(8)));
    else if (line.startsWith("WL_ASSERT ")) assertions.push(parseUnambiguousJson(line.slice(10)));
    else if (line.startsWith("WL_C_THREAD_HANDOFF ")) {
      if (expected !== "c") throw new Error("Invalid C thread handoff site");
      threadHandoffs.push(parseUnambiguousJson(line.slice(20)));
    }
    else if (line === "WL_RUST_GLOBAL_ALLOCATOR") {
      if (rustAllocator || expected !== "rust") throw new Error("Invalid Rust allocator marker");
      rustAllocator = true;
    }
    else if (line.startsWith("WL_PROCESS_BOUNDARY_PROFILE ")) {
      if (processBoundaryProfile) throw new Error("Duplicate process boundary marker profile");
      processBoundaryProfile = z.strictObject({ version: z.union([z.literal(1), z.literal(2)]) })
        .parse(parseUnambiguousJson(line.slice("WL_PROCESS_BOUNDARY_PROFILE ".length))).version;
    }
    else if (line.startsWith("WL_RUST_PTHREAD_PROFILE ")) {
      if (profile.rustPthreadCustodyProfile || expected !== "rust") throw new Error("Invalid Rust pthread custody profile");
      profile.rustPthreadCustodyProfile = RustPthreadCustodyProfileSchema.parse(parseUnambiguousJson(line.slice(24)));
    }
    else if (line.startsWith("WL_C_THREAD_CUSTODY ")) {
      if (profile.cThreadCustody || expected !== "c") throw new Error("Invalid C thread custody profile");
      profile.cThreadCustody = CThreadCustodySchema.parse(parseUnambiguousJson(line.slice("WL_C_THREAD_CUSTODY ".length)));
    }
    else if (line.startsWith("WL_C_JOIN_HANDLE_CUSTODY ")) {
      if (profile.cJoinHandleCustody || expected !== "c") throw new Error("Invalid C join handle custody profile");
      Object.assign(profile, z.strictObject({ cJoinHandleCustody: z.literal(true) })
        .parse(parseUnambiguousJson(line.slice("WL_C_JOIN_HANDLE_CUSTODY ".length))));
    }
    else if (line.startsWith("WL_THREAD_PROFILE ")) {
      if (profile.closedThreadProfile || expected !== "c") throw new Error("Invalid compiler thread profile");
      Object.assign(profile, z.strictObject({ closedThreadProfile: z.literal(true), libcThreadProfile: z.literal(true).optional() })
        .parse(parseUnambiguousJson(line.slice(18))));
    }
    else if (line.trim()) throw new Error("Unexpected compiler inventory output");
  }
  if (expectedProcessSummary && !providerSummary && !providerIncomplete) throw new Error("Process provider summary is missing");
  const result = CompilerInventorySchema.parse({ sites, skipped, ...(assertions.length ? { assertions } : {}),
    ...(providerSummary ? { processProviderEvidence: { summarySha256: expectedProcessSummary,
      count: providerObligations.length, obligations: providerObligations } } : {}),
    ...(threadHandoffs.length ? { cThreadHandoffSites: threadHandoffs } : {}),
    ...(processBoundaryProfile === 1 ? { processBoundaryProfiles: [expected] } : {}),
    ...(processBoundaryProfile === 2 ? { processBoundaryProfilesV2: [expected] } : {}),
    ...profile });
  const ids = new Set<number>();
  for (const site of result.sites) {
    if (site.language !== expected || !validCompilerSiteId(site) || ids.has(site.id)) {
      throw new Error("Invalid compiler site identity");
    }
    ids.add(site.id);
  }
  if (result.skipped.some((site) => site.language !== expected)) throw new Error("Invalid compiler skip identity");
  if (expected !== "c" && result.assertions?.length) throw new Error("Invalid compiler assertion language");
  return result;
}

// Only a single C translation unit can certify the whole target
export function appendCompilerInventory(target: CompilerInventory, unit: CompilerInventory, singleCUnit: boolean): void {
  const existing = [...(target.processBoundaryProfiles ?? []), ...(target.processBoundaryProfilesV2 ?? [])];
  const pending = [target.processProviderEvidence, unit.processProviderEvidence].some((evidence) =>
    evidence && (evidence.count || ("peerObligations" in evidence && Array.isArray(evidence.peerObligations) && evidence.peerObligations.length)));
  if (pending && (target.processBoundaryProfilesV2?.length || unit.processBoundaryProfilesV2?.length ||
      target.processBoundaryProfiles?.includes("c") || unit.processBoundaryProfiles?.includes("c"))) {
    throw new Error("Pending providers cannot establish process coverage");
  }
  if ([...(unit.processBoundaryProfiles ?? []), ...(unit.processBoundaryProfilesV2 ?? [])].some((language) => existing.includes(language)))
    throw new Error("Duplicate process boundary marker profile");
  if (unit.cThreadCustody) {
    if ((unit.cThreadCustody.rustSourceSha256 === undefined) !== singleCUnit || target.cThreadCustody) throw new Error("Unexpected C thread custody profile");
    target.cThreadCustody = unit.cThreadCustody;
  }
  if (unit.cJoinHandleCustody) {
    if (target.cJoinHandleCustody) throw new Error("Duplicate C join handle custody profile");
    target.cJoinHandleCustody = true;
  }
  if (unit.processProviderEvidence) {
    if (target.processProviderEvidence) throw new Error("Duplicate process provider evidence");
    target.processProviderEvidence = unit.processProviderEvidence;
  }
  target.sites.push(...unit.sites);
  target.skipped.push(...unit.skipped);
  if (unit.processBoundaryProfiles) target.processBoundaryProfiles = [...(target.processBoundaryProfiles ?? []), ...unit.processBoundaryProfiles];
  if (unit.processBoundaryProfilesV2) target.processBoundaryProfilesV2 = [...(target.processBoundaryProfilesV2 ?? []), ...unit.processBoundaryProfilesV2];
  if (unit.assertions) target.assertions = [...(target.assertions ?? []), ...unit.assertions];
  if (unit.cThreadHandoffSites) {
    if (target.cThreadHandoffSites) throw new Error("Duplicate C thread handoff inventory");
    target.cThreadHandoffSites = unit.cThreadHandoffSites;
  }
  if (unit.rustPthreadCustodyProfile) {
    if (target.rustPthreadCustodyProfile) throw new Error("Duplicate Rust pthread custody profile");
    target.rustPthreadCustodyProfile = unit.rustPthreadCustodyProfile;
  }
  if (singleCUnit && unit.closedThreadProfile) {
    target.closedThreadProfile = true;
    if (unit.libcThreadProfile) target.libcThreadProfile = true;
  }
}

// Emission is established by the compiler, including disabled assertions
export function reconcileAssertions(adapted: GenericResult, inventory: CompilerInventory): GenericResult {
  const expected = adapted.assertions ?? [];
  const actual = inventory.assertions ?? [];
  if (expected.length !== actual.length) throw new Error("Invalid assertion inventory");
  const emitted = new Map<string, boolean>();
  for (const item of actual) {
    const match = expected.find((value) => value.siteId === item.siteId && value.line === item.line && value.column === item.column);
    if (!match || emitted.has(item.siteId)) throw new Error("Invalid assertion inventory");
    emitted.set(item.siteId, item.emitted);
  }
  return { ...adapted, metadata: { ...adapted.metadata, siteMap: adapted.metadata.siteMap.map((site) => {
    if (emitted.get(site.id) !== false) return site;
    const { checkKind: _checkKind, ...rest } = site;
    return { ...rest, checkUnsupported: "assertion-unavailable" as const };
  }) } };
}

export function compilerSites(adapted: GenericResult, value: CompilerInventory): TraceBundle["siteMap"] {
  const result: TraceBundle["siteMap"] = [];
  const originalLines = lineOffsets(adapted.source.original);
  const locations = { c: compilerLocations(adapted.source.c), rust: compilerLocations(adapted.source.rust) };
  const remappedC = hasCLineRemap(adapted.source.c);
  const sourceSites = new Map(adapted.metadata.siteMap.map((site) => [site.id, site]));
  const addedClosedSites = new Set<string>();
  const add = (language: Language, line: number, column: number, id: string, label: string, required: boolean, closedSite?: string) => {
    const source = adapted.source[language];
    const { starts, at } = locations[language];
    const position = at(line, column);
    if (!position) {
      if (required) throw new Error("Compiler site has an invalid line or byte column");
      return;
    }
    const range = { ...position, startLine: lineAt(starts, position.start), endLine: lineAt(starts, position.end) };
    const copied = adapted.sourceMaps?.[language]?.find((item) => item.generatedStart <= position.start &&
      position.end <= item.generatedStart + item.length);
    let original: TraceBundle["siteMap"][number]["original"] = null;
    if (copied && !(language === "c" && remappedC)) {
      const start = copied.originalStart + position.start - copied.generatedStart;
      const end = start + position.end - position.start;
      if (source.slice(position.start, position.end) !== adapted.source.original.slice(start, end)) throw new Error("Compiler source map differs from authored text");
      original = { sourceId: "original", range: { start, end, startLine: lineAt(originalLines, start), endLine: lineAt(originalLines, end) } };
    }
    if (closedSite) {
      const authored = sourceSites.get(closedSite);
      const authoredLabel = closedSite.startsWith("c-lock-release-") ? "lock-release" :
        closedSite.startsWith("c-lock-init-") ? "lock-init" :
          closedSite.startsWith("c-lock-destroy-") ? "lock-destroy" : "lock-request";
      // Macro-expanded pthread calls keep their direct copied original mapping and bind a synthetic authored site
      if (!authored && original && language === "c") {
        if (!addedClosedSites.has(closedSite)) {
          addedClosedSites.add(closedSite);
          result.push({ id: closedSite, label: authoredLabel, language: "c", sourceId: "c", range, original,
            callableId: null, resourceId: null });
        }
      } else {
        // The replaced wrapper name is not copied text, but carries its exact original source site
        if (!authored?.original || authored.language !== "c" || authored.sourceId !== "c" ||
            authored.label !== authoredLabel ||
            range.start < authored.range.start || range.end > authored.range.end) {
          throw new Error("Closed mutex observation has an invalid source binding");
        }
        original = authored.original;
      }
    }
    result.push({ id, label, language, sourceId: language, range, original,
      callableId: null, resourceId: null });
  };
  for (const site of value.sites) {
    add(site.language, site.line, site.column, compilerSiteId(site), compilerSiteLabel(site), true,
      site.kind === "pthread" ? site.closedUnlockSite ?? site.closedLockSite ?? site.closedInitSite ?? site.closedDestroySite : undefined);
  }
  for (const [index, site] of value.skipped.entries()) {
    if (!isPthreadOperation(site.operation) && !isPthreadBarrierOperation(site.operation) &&
        !isRustMutexOperation(site.operation) && !isRustIndirectCall(site.operation) && !isRustAllocatorOperation(site.operation) &&
        site.operation !== "process-boundary") continue;
    // Keep the existing site bound while retaining skipped inventory separately
    if (result.length + adapted.metadata.siteMap.length >= 4096) break;
    add(site.language, site.line, site.column, compilerSkippedSiteId(site, index), `Unsupported ${site.operation}`, false);
  }
  // Register process-wide runtime wrapper sites for link-interposed pthread, heap, and Rust mutex calls,
  // except on #line-remapped C-only files that emitted no source-mapped sites (avoid fabricated links).
  const omitRemappedWrapSites = remappedC && adapted.source.rust.trim().length === 0 &&
    result.length === 0 && adapted.metadata.siteMap.length === 0;
  if (!omitRemappedWrapSites) {
    const wrapLanguage: Language = adapted.source.c.trim().length > 0 ? "c" : "rust";
    const wrapSites: readonly [string, string][] = [
      ["wl-wrap-thread-create", "thread-create"],
      ["wl-wrap-thread-join", "join"],
      ["wl-wrap-thread-detach", "thread-detach"],
      ["wl-wrap-mutex-init", "lock-init"],
      ["wl-wrap-mutex-lock", "lock-request"],
      ["wl-wrap-mutex-trylock", "lock-request"],
      ["wl-wrap-mutex-unlock", "lock-release"],
      ["wl-wrap-mutex-destroy", "lock-destroy"],
      ["wl-wrap-heap-alloc", "heap allocation"],
      ["wl-wrap-heap-free", "heap release"],
      ["wl-wrap-heap-access", "heap access"],
      ["wl-wrap-rust-mutex-lock", "Rust mutex lock"],
      ["wl-wrap-rust-mutex-trylock", "Rust mutex try_lock"],
      ["wl-wrap-rust-mutex-unlock", "Rust mutex unlock"],
    ];
    for (const [id, label] of wrapSites) {
      if (result.length + adapted.metadata.siteMap.length >= 4096) break;
      result.push({ id, label, language: wrapLanguage, sourceId: wrapLanguage,
        range: { start: 0, end: 0, startLine: 1, endLine: 1 }, original: null,
        callableId: null, resourceId: null });
    }
  }
  if (result.length + adapted.metadata.siteMap.length > 4096) throw new Error("Compiler site inventory exceeds the recording limit");
  return result;
}

// Link-time wrappers can emit native records without a dedicated compiler
// instruction site. Only register wrappers present in the bounded site map
export function compilerWaitSites(adapted: GenericResult, inventory: CompilerInventory): Set<string> {
  const sites = new Set(adapted.metadata.siteMap.map(({ id }) => id));
  for (const site of inventory.sites) {
    if (site.kind === "pthread" || site.kind === "rust-mutex") sites.add(compilerSiteId(site));
  }
  for (const { id } of compilerSites(adapted, inventory)) if (isWrappedSite(id)) sites.add(id);
  return sites;
}
