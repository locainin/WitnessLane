// Checks compiler inventory profiles, storage and site relations
// Keeps validation issues in the same order as the recording contract

import type { z } from "zod";
import type { CompilerInventory } from "../compiler-inventory";
import { u64DecimalPattern as decimalPattern } from "../../trace/primitives";

export function validateCompilerInventory(inventory: CompilerInventory, context: z.RefinementCtx): void {
  const sites = new Map(inventory.sites.map((site) => [site.id, site]));
  const boundaryProfiles = [...(inventory.processBoundaryProfiles ?? []), ...(inventory.processBoundaryProfilesV2 ?? [])];
  // Pending calls cannot certify a process profile for this unit or a version 2 profile
  const provider = inventory.processProviderEvidence;
  const unresolved = provider && (provider.count || ("version" in provider && provider.peerObligations?.length));
  if (unresolved && (boundaryProfiles.includes("c") || inventory.processBoundaryProfilesV2?.length)) {
    context.addIssue({ code: "custom", message: "Pending providers cannot establish process coverage" });
  }
  if (new Set(boundaryProfiles).size !== boundaryProfiles.length || inventory.skipped.some((site) =>
    boundaryProfiles.includes(site.language) && site.operation === "process-boundary" &&
    (site.functionName === "<unmapped>" || site.functionName === "<module>" ||
      site.reason === "analysis-limit" || site.reason === "unsupported-control-flow"))) {
    context.addIssue({ code: "custom", message: "Invalid process boundary marker profile" });
  }
  if (inventory.cThreadCustody && inventory.closedThreadProfile) {
    context.addIssue({ code: "custom", message: "C thread custody and the closed C profile require different builds" });
  }
  if (inventory.libcThreadProfile && !inventory.closedThreadProfile) {
    context.addIssue({ code: "custom", message: "Libc qualification requires the closed C thread profile" });
  }
  if (inventory.closedThreadProfile && (inventory.sites.some((site) => site.language !== "c") ||
      inventory.skipped.some((site) => site.language !== "c"))) {
    context.addIssue({ code: "custom", message: "Closed thread profile requires a C-only inventory" });
  }
  if (inventory.cThreadHandoffSites && new Set(inventory.cThreadHandoffSites.map((site) => site.siteId)).size !== inventory.cThreadHandoffSites.length) {
    context.addIssue({ code: "custom", message: "Duplicate C thread handoff site" });
  }
  if (inventory.cJoinHandleCustody && !inventory.cThreadHandoffSites?.length) {
    context.addIssue({ code: "custom", message: "C join handle custody requires C thread handoff sites" });
  }
  // A partial lifecycle cannot establish custody for a recorded mutex
  const custodyGroups = new Map<number, Set<string>>();
  const custodyPositions = new Set<string>();
  for (const site of inventory.sites) {
    if (site.kind !== "pthread" || site.rustPthreadCustody === undefined) continue;
    const position = `${site.line}:${site.column}`;
    if (custodyPositions.has(position)) context.addIssue({ code: "custom", message: "Ambiguous Rust pthread custody position" });
    custodyPositions.add(position);
    const operations = custodyGroups.get(site.rustPthreadCustody) ?? new Set<string>();
    operations.add(site.operation);
    custodyGroups.set(site.rustPthreadCustody, operations);
  }
  if (!!inventory.rustPthreadCustodyProfile !== (custodyGroups.size > 0) ||
      [...custodyGroups.values()].some((operations) =>
        ["pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_unlock", "pthread_mutex_destroy"]
          .some((operation) => !operations.has(operation)))) {
    context.addIssue({ code: "custom", message: "Incomplete Rust pthread custody profile" });
  }
  if (inventory.sites.some((site) => site.kind === "pthread" && site.rustPthreadCustody !== undefined &&
      (site.language !== "rust" || site.abi !== "c" || site.closedInitSite || site.closedLockSite || site.closedUnlockSite || site.closedDestroySite || site.peerClosedSite))) {
    context.addIssue({ code: "custom", message: "Invalid Rust pthread custody" });
  }
  if (inventory.sites.some((site) => site.kind === "pthread" && site.peerClosedSite &&
      (site.language !== "rust" || site.abi !== "c" ||
       !["pthread_mutex_lock", "pthread_mutex_trylock", "pthread_mutex_unlock"].includes(site.operation) ||
       site.closedInitSite || site.closedLockSite || site.closedUnlockSite || site.closedDestroySite))) {
    context.addIssue({ code: "custom", message: "Invalid closed mutex qualification" });
  }
  if (inventory.sites.some((site) => site.kind === "pthread" && site.closedUnlockSite &&
      (site.language !== "c" || site.operation !== "pthread_mutex_unlock" || site.abi !== "c"))) {
    context.addIssue({ code: "custom", message: "Invalid closed mutex qualification" });
  }
  if (inventory.sites.some((site) => site.kind === "pthread" && site.closedLockSite &&
      (site.language !== "c" || !["pthread_mutex_lock", "pthread_mutex_trylock"].includes(site.operation) || site.abi !== "c"))) {
    context.addIssue({ code: "custom", message: "Invalid closed mutex qualification" });
  }
  if (inventory.sites.some((site) => site.kind === "pthread" && site.closedInitSite &&
      (site.language !== "c" || site.operation !== "pthread_mutex_init" || site.abi !== "c"))) {
    context.addIssue({ code: "custom", message: "Invalid closed mutex qualification" });
  }
  if (inventory.sites.some((site) => site.kind === "pthread" && site.closedDestroySite &&
      (site.language !== "c" || site.operation !== "pthread_mutex_destroy" || site.abi !== "c"))) {
    context.addIssue({ code: "custom", message: "Invalid closed mutex qualification" });
  }
  // One compiler ID must name only one operation
  if (sites.size !== inventory.sites.length) {
    context.addIssue({ code: "custom", message: "Duplicate compiler operation ID" });
  }
  // Compare storage bounds without losing large integer precision
  const sizes = new Map<string, string>();
  for (const site of inventory.sites) {
    if (!("storage" in site) || !site.storage) continue;
    const { symbol, sizeBytes, offsetBytes } = site.storage;
    if (!decimalPattern.test(sizeBytes) || !decimalPattern.test(offsetBytes)) continue;
    const key = JSON.stringify([site.language, symbol]);
    const prior = sizes.get(key);
    if ((prior !== undefined && prior !== sizeBytes) || BigInt(sizeBytes) === 0n ||
        BigInt(offsetBytes) + BigInt(site.widthBytes) > BigInt(sizeBytes)) {
      context.addIssue({ code: "custom", message: "Invalid compiler static storage" });
    }
    sizes.set(key, sizeBytes);
  }
  // Keep each relation tied to the operation kinds it claims
  const seen = new Set<string>();
  for (const relation of inventory.relations ?? []) {
    if (relation.kind === "comparison-guard") {
      const comparison = sites.get(relation.comparisonSite);
      const call = sites.get(relation.callSite);
      const identity = `${relation.kind}:${relation.comparisonSite}:${relation.callSite}`;
      if (!comparison || comparison.kind !== "comparison" || !call || call.kind !== "callsite" ||
          comparison.language !== call.language || comparison.functionName !== call.functionName || seen.has(identity)) {
        context.addIssue({ code: "custom", message: "Invalid compiler comparison guard" });
      }
      seen.add(identity);
      continue;
    }
    if (relation.kind === "call-return") {
      const call = sites.get(relation.callSite);
      const read = sites.get(relation.readSite);
      const identity = `${relation.kind}:${relation.callSite}`;
      if (!call || call.kind !== "callsite" || !read || read.kind !== "valueread" ||
          read.language !== call.language || read.functionName !== call.callee ||
          !call.widthBytes || call.widthBytes !== read.widthBytes || seen.has(identity)) {
        context.addIssue({ code: "custom", message: "Invalid compiler call return" });
      }
      seen.add(identity);
      continue;
    }
    if (relation.kind === "comparison-input") {
      const comparison = sites.get(relation.comparisonSite);
      const input = sites.get(relation.inputSite);
      const identity = `${relation.kind}:${relation.comparisonSite}:${relation.operand}`;
      if (!comparison || comparison.kind !== "comparison" || !input ||
          (input.kind !== "valueread" && input.kind !== "callsite") || input.id === comparison.id ||
          input.language !== comparison.language || input.functionName !== comparison.functionName ||
          input.widthBytes !== comparison.widthBytes || seen.has(identity)) {
        context.addIssue({ code: "custom", message: "Invalid compiler comparison input" });
      }
      seen.add(identity);
      continue;
    }
    const first = sites.get(relation.kind === "load-copy" ? relation.readSite : relation.boundSite);
    const second = sites.get(relation.kind === "load-copy" ? relation.writeSite : relation.accessSite);
    const index = relation.kind === "guarded-index" && relation.indexSite !== undefined ? sites.get(relation.indexSite) : undefined;
    const identity = relation.kind === "load-copy" ? `${relation.kind}:${relation.readSite}:${relation.writeSite}`
      : `${relation.kind}:${relation.boundSite}:${relation.accessSite}:${relation.predicate}:${relation.strideBytes}:${relation.indexSite ?? ""}`;
    if (!first || !second || first.id === second.id || first.kind !== "valueread" ||
      (relation.kind === "guarded-index" && relation.indexSite !== undefined &&
        (!index || index.kind !== "valueread" || index.language !== first.language ||
         index.functionName !== first.functionName || index.id === second.id)) ||
      first.language !== second.language || first.functionName !== second.functionName ||
      (relation.kind === "load-copy" && (second.kind !== "valuewrite" || first.widthBytes !== second.widthBytes)) ||
      seen.has(identity)) {
      context.addIssue({ code: "custom", message: "Invalid compiler operation relation" });
    }
    seen.add(identity);
  }
}
