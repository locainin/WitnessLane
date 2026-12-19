// Validates compiler inventory bindings and native mutex observations
// Keeps compiler site claims tied to recorded sources and events

import { canonicalJson, sha256, TraceError, type TraceBundle } from "../trace";
import { compilerLocations } from "../trace/location";
import { compilerMemoryOrder, compilerSiteId, compilerSiteLabel, compilerSkippedSiteId,
  isCompilerSiteId, isPthreadBarrierOperation, isPthreadOperation, isRustAllocatorOperation, isRustIndirectCall, isRustMutexOperation,
  cThreadSourcesMatch, qualifiedThreadCallSites, validCompilerSiteId, type CompilerInventory, type CompilerSite } from "../capture/compiler-inventory";
import { HeapAccessSchema, HeapAllocateSchema, HeapFreeAttemptSchema, HeapFreeCompleteSchema } from "../heap/evidence";
import { decodeNativeChannel, type NativeObservation } from "../journal/records";
import { matchesPthreadRecord } from "../coverage/pthread";
import type { NativeRecordingBundle } from "./native";

export async function checkCompilerInventory(inventory: CompilerInventory, timeline: TraceBundle,
  envelope: Pick<NativeRecordingBundle, "compilerObserver" | "observationProfile" | "captureOptions" | "buildReceipt">): Promise<void> {
  const observerDeclared = envelope.compilerObserver !== undefined;
  const providerEvidence = inventory.processProviderEvidence;
  if (providerEvidence) {
    if (!observerDeclared) throw new TraceError("Invalid process provider source binding");
    if ("version" in providerEvidence) {
      const tools = envelope.buildReceipt?.tools;
      const [c, rust] = providerEvidence.units;
      if (tools && (c.compilerSha256 !== tools.clang || rust.compilerSha256 !== tools.rustc ||
          rust.driverSha256 !== tools.rustDriver)) throw new TraceError("Invalid mixed process provider compiler binding");
      if (envelope.buildReceipt?.version === 2 && providerEvidence.units.some((unit, index) => {
        const built = envelope.buildReceipt?.version === 2 ? envelope.buildReceipt.units[index] : undefined;
        return !built || built.language !== unit.language || built.sourceSha256 !== unit.sourceSha256 ||
          built.irSha256 !== unit.irSha256 || built.compilerSha256 !== unit.compilerSha256 || built.driverSha256 !== unit.driverSha256;
      })) throw new TraceError("Invalid mixed process provider compiler binding");
      let offset = 0;
      let peerOffset = 0;
      for (const unit of providerEvidence.units) {
        const rows = providerEvidence.obligations.slice(offset, offset + unit.count);
        const encoded = rows.map((row) => `WL_PROCESS_PROVIDER_OBLIGATION ${canonicalJson(row)}\n`).join("");
        if (!timeline.sources.some((source) => source.id === unit.language && source.sha256 === unit.sourceSha256) ||
            await sha256(encoded) !== unit.obligationsSha256) {
          throw new TraceError("Invalid mixed process provider binding");
        }
        offset += unit.count;
        if (providerEvidence.peerObligations) {
          if (unit.peerCount === undefined) throw new TraceError("Invalid mixed peer binding");
          const peers = providerEvidence.peerObligations.slice(peerOffset, peerOffset + unit.peerCount);
          const peerRows = peers.map((peer) => `WL_PROCESS_PEER_OBLIGATION ${canonicalJson(peer)}\n`).join("");
          if (await sha256(peerRows) !== unit.peerObligationsSha256) throw new TraceError("Invalid mixed peer binding");
          peerOffset += unit.peerCount;
        }
      }
    } else if (!timeline.sources.some(({ id }) => id === "c") || providerEvidence.obligations.some(({ sourceSha256 }) =>
      !timeline.sources.some((source) => source.id === "c" && source.sha256 === sourceSha256))) {
      throw new TraceError("Invalid process provider source binding");
    }
  }
  if (!observerDeclared && (inventory.closedThreadProfile || inventory.cThreadCustody || inventory.cJoinHandleCustody || inventory.cThreadHandoffSites ||
      inventory.sites.some((site) => site.kind === "pthread" && (site.closedUnlockSite !== undefined || site.closedLockSite !== undefined ||
        site.closedInitSite !== undefined || site.closedDestroySite !== undefined || site.peerClosedSite !== undefined || site.rustPthreadCustody !== undefined)))) {
    throw new TraceError("Compiler qualification is missing observer provenance");
  }
  // This certificate covers the complete C-only executable, not just its inventoried sites
  if (inventory.closedThreadProfile && (!timeline.sources.some(({ id }) => id === "c") ||
      timeline.sources.some(({ id }) => id === "rust"))) {
    throw new TraceError("Closed C thread profile requires a single C source unit");
  }
  if (inventory.cThreadCustody && (envelope.observationProfile !== "observe" || envelope.captureOptions?.focus ||
      !cThreadSourcesMatch(timeline.sources, inventory.cThreadCustody))) {
    throw new TraceError("C thread custody requires the certified source units in an unfocused native recording");
  }
  const rustCustody = inventory.sites.some((site) => site.kind === "pthread" && site.rustPthreadCustody !== undefined);
  if (rustCustody) {
    const cUnit = timeline.sources.find(({ id }) => id === "c");
    const inertC = inventory.rustPthreadCustodyProfile?.inertC;
    if (cUnit?.sha256 !== inertC?.sourceSha256 || inventory.sites.some((site) => site.language === "c") ||
        inventory.skipped.some((site) => site.language === "c")) {
      throw new TraceError("Rust pthread custody requires a single Rust unit or a certified inert C unit");
    }
  }
  const sites = new Map(timeline.siteMap.map((site) => [site.id, site]));
  const units = new Map(timeline.sources.filter(({ id }) => id === "c" || id === "rust")
    .map(({ id, text }) => [id, compilerLocations(text)]));
  const identified = new Map<string, CompilerSite>();
  const skippedIds = new Set<string>();
  const assertionIds = new Set<string>();
  const source = timeline.sources.find((item) => item.id === "c");
  if (inventory.cThreadHandoffSites && !qualifiedThreadCallSites(timeline, inventory.cThreadHandoffSites))
    throw new TraceError("Invalid C thread handoff source binding");
  for (const assertion of inventory.assertions ?? []) {
    const site = sites.get(assertion.siteId);
    const location = units.get("c")?.at(assertion.line, assertion.column);
    if (assertionIds.has(assertion.siteId) || !site || !location || !source || site.language !== "c" || site.sourceId !== "c" ||
        site.range.start !== location.start || !/^assert\s*\(/.test(source.text.slice(site.range.start, site.range.end)) ||
        (assertion.emitted ? site.checkKind !== "predicate" || !!site.checkUnsupported
          : site.checkKind !== undefined || site.checkUnsupported !== "assertion-unavailable")) {
      throw new TraceError("Invalid compiler assertion inventory");
    }
    assertionIds.add(assertion.siteId);
  }
  for (const item of inventory.sites) {
    const id = compilerSiteId(item);
    const site = sites.get(id);
    const location = units.get(item.language)?.at(item.line, item.column);
    if (!validCompilerSiteId(item) || identified.has(id) || !site || !location ||
        site.language !== item.language || site.sourceId !== item.language ||
        site.range.start !== location.start || site.range.end !== location.end ||
        site.label !== compilerSiteLabel(item)) {
      throw new TraceError("Invalid compiler site inventory");
    }
    if (item.kind === "pthread" && (item.closedUnlockSite || item.closedLockSite || item.closedInitSite || item.closedDestroySite)) {
      const authored = sites.get((item.closedUnlockSite ?? item.closedLockSite ?? item.closedInitSite ?? item.closedDestroySite)!);
      const label = item.closedLockSite ? "lock-request" : item.closedInitSite ? "lock-init" : item.closedDestroySite ? "lock-destroy" : "lock-release";
      if (!authored || authored.sourceId !== "c" || authored.language !== "c" || authored.label !== label ||
          site.range.start < authored.range.start || site.range.end > authored.range.end ||
          !authored.original || !site.original || site.original.sourceId !== authored.original.sourceId ||
          site.original.range.start !== authored.original.range.start || site.original.range.end !== authored.original.range.end) {
        throw new TraceError("Invalid closed mutex source binding");
      }
    }
    identified.set(id, item);
  }
  for (const [index, item] of inventory.skipped.entries()) {
    if (!isPthreadOperation(item.operation) && !isPthreadBarrierOperation(item.operation) &&
        !isRustMutexOperation(item.operation) && !isRustIndirectCall(item.operation) && !isRustAllocatorOperation(item.operation) &&
        item.operation !== "process-boundary") continue;
    const id = compilerSkippedSiteId(item, index);
    const site = sites.get(id);
    const location = units.get(item.language)?.at(item.line, item.column);
    const kind = item.operation === "process-boundary" ? "process" : isRustAllocatorOperation(item.operation) ? "heap" : "pthread";
    if (!site) {
      if (observerDeclared && location && timeline.siteMap.length < 4096)
        throw new TraceError(`Skipped ${kind} site is missing from source map`);
      continue;
    }
    if (!location || site.language !== item.language || site.sourceId !== item.language ||
        site.range.start !== location.start || site.range.end !== location.end || site.label !== `Unsupported ${item.operation}`) {
      throw new TraceError(`Invalid skipped ${kind} site`);
    }
    skippedIds.add(id);
  }
  // Observer metadata promises an inventory for every emitted compiler site
  if (observerDeclared) {
    for (const id of sites.keys()) {
      if (!identified.has(id) && isCompilerSiteId(id)) throw new TraceError("Compiler site is missing from inventory");
      if (/^g-[cr]-pthread-skip-[0-9]+$/.test(id) && !skippedIds.has(id)) throw new TraceError("Skipped pthread site is missing from inventory");
      if (/^g-[cr]-heap-skip-[0-9]+$/.test(id) && !skippedIds.has(id)) throw new TraceError("Skipped heap site is missing from inventory");
      if (/^g-[cr]-process-skip-[0-9]+$/.test(id) && !skippedIds.has(id)) throw new TraceError("Skipped process site is missing from inventory");
      if (/^g-c-assert-[0-9]+$/.test(id) && !assertionIds.has(id) &&
          !["binding", "probes-unavailable"].includes(sites.get(id)?.checkUnsupported ?? "")) {
        throw new TraceError("Compiler assertion is missing from inventory");
      }
    }
  }
  for (const { siteId, kind, value, memory, atomic, rmw, fenceOrder, comparison, heap, barrier, moduleLoad, indirectCall } of timeline.events) {
    if (siteId && skippedIds.has(siteId)) {
      const kind = siteId.includes("-process-skip-") ? "process" : siteId.includes("-heap-skip-") ? "heap" : "pthread";
      throw new TraceError(`Skipped ${kind} site has a timeline observation`);
    }
    if (siteId && assertionIds.has(siteId) && !["threadstart", "threadend", "status"].includes(kind) &&
        (kind !== "check" || value !== "0")) {
      throw new TraceError("Invalid compiler assertion observation");
    }
    const site = siteId === null ? undefined : identified.get(siteId);
    const isWrapHeapSite = siteId === "wl-wrap-heap-alloc" || siteId === "wl-wrap-heap-free" || siteId === "wl-wrap-heap-access";
    if (heap && !site && !isWrapHeapSite) throw new TraceError("Heap observation is missing its compiler site");
    if (kind === "atomicfence" && site?.kind !== "atomicfence") throw new TraceError("Fence is missing its compiler site");
    if (moduleLoad && site?.kind !== "module-load") throw new TraceError("Module load observation is missing its compiler site");
    if (indirectCall && site?.kind !== "indirect-call") throw new TraceError("Indirect call observation is missing its compiler site");
    // Diagnostic provenance rows do not assert a compiler-site certificate
    if (kind === "provenance") continue;
    if (isWrapHeapSite && !site) {
      if (kind === "threadstart" || kind === "threadend" || kind === "status") continue;
      if (memory) throw new TraceError("Invalid wrapped heap observation");
      if (siteId === "wl-wrap-heap-alloc") {
        if (kind !== "heapallocate" || !HeapAllocateSchema.safeParse(heap).success) {
          throw new TraceError("Invalid compiler heap allocation");
        }
      } else if (siteId === "wl-wrap-heap-free") {
        const valid = (kind === "heapfreeattempt" && HeapFreeAttemptSchema.safeParse(heap).success) ||
          (kind === "heapfreecomplete" && HeapFreeCompleteSchema.safeParse(heap).success);
        if (!valid) throw new TraceError("Invalid compiler heap release");
      } else if (siteId === "wl-wrap-heap-access") {
        if (kind !== "heapaccess" || !HeapAccessSchema.safeParse(heap).success) {
          throw new TraceError("Invalid compiler heap access");
        }
      }
      continue;
    }
    if (!site) continue;
    // Automatic thread registration reuses the first probe's source site
    if (kind === "threadstart" || kind === "threadend" || kind === "status") continue;
    // Mutex API observations belong to the native journal
    if (site.kind === "pthread" || site.kind === "rust-mutex") throw new TraceError("Invalid compiler mutex timeline observation");
    if (site.kind === "sync") {
      // An unsuccessful pthread call records zero instead of a live address
      if (kind !== "pointervalue" || !value || (value === "0" && (site.language === "rust" ||
          site.operation === "unlock" || site.operation === "publish"))) throw new TraceError("Invalid synchronization address");
      continue;
    }
    if (site.kind === "mutex-borrow") {
      if (kind !== "pointervalue" || !value || value === "0") throw new TraceError("Invalid scoped Rust mutex address");
      continue;
    }
    if (site.kind === "pthread-barrier" || site.kind === "rust-barrier") {
      const expected = site.operation === "pthread_barrier_init" ? ["barrierinit"] :
        site.operation === "pthread_barrier_destroy" ? ["barrierdestroy"] : ["barrierarrive", "barrierleave"];
      if (!barrier || !expected.includes(kind) || memory || heap || atomic || rmw || comparison) {
        throw new TraceError("Invalid compiler barrier observation");
      }
      continue;
    }
    if (site.kind === "heapallocate") {
      const item = HeapAllocateSchema.safeParse(heap);
      const validLayout = site.allocator === "rust-global"
        ? (item.data?.allocator === "rust-global" ? item.data.layout != null : item.data?.layout === undefined)
        : item.data?.layout === undefined;
      if (kind !== "heapallocate" || !item.success || !validLayout ||
          (item.data.allocator && item.data.allocator !== site.allocator) || memory) {
        throw new TraceError("Invalid compiler heap allocation");
      }
      continue;
    }
    if (site.kind === "heapfree") {
      if (memory) throw new TraceError("Invalid compiler heap release");
      if (kind === "heapfreeattempt") {
        const attempt = HeapFreeAttemptSchema.safeParse(heap);
        const validLayout = site.allocator === "rust-global"
          ? (attempt.data?.allocator === "rust-global" ? attempt.data.layout != null : attempt.data?.layout === undefined)
          : attempt.data?.layout === undefined;
        if (!attempt.success || attempt.data.provenance !== site.provenance || !validLayout ||
            (site.operation === "realloc") !== (attempt.data.operation === "realloc") ||
            (attempt.data.reason !== undefined && (site.operation !== "realloc" || attempt.data.allocator !== null || attempt.data.allocationId !== null)) ||
            (!!attempt.data.allocator && attempt.data.allocator !== site.allocator)) {
          throw new TraceError("Invalid compiler heap release");
        }
      } else if (kind === "heapfreecomplete") {
        const completion = HeapFreeCompleteSchema.safeParse(heap);
        if (!completion.success || (site.operation === "realloc") !== (completion.data.released !== undefined)) {
          throw new TraceError("Invalid compiler heap release");
        }
      } else {
        throw new TraceError("Invalid compiler heap release");
      }
      continue;
    }
    if (site.kind === "heapaccess") {
      const item = HeapAccessSchema.safeParse(heap);
      if (kind !== "heapaccess" || !item.success || item.data.widthBytes !== site.widthBytes ||
          item.data.mode !== site.operation || item.data.atomicity !== (site.atomic ? "atomic" : "non-atomic") || memory) {
        throw new TraceError("Invalid compiler heap access");
      }
      continue;
    }
    if (site.kind === "callsite" || site.kind === "module-load" || site.kind === "indirect-call") {
      if (kind !== "callsite" || value !== null || memory || (site.kind === "module-load") !== (moduleLoad !== undefined) ||
          (site.kind === "indirect-call") !== (indirectCall !== undefined) ||
          (site.kind === "module-load" && moduleLoad?.phase === "attempt" &&
            (site.operation === "dlmopen") !== (moduleLoad.namespace !== undefined))) {
        throw new TraceError("Invalid compiler callsite observation");
      }
      continue;
    }
    if (site.kind === "atomicfence") {
      if (kind !== "atomicfence" || fenceOrder !== compilerMemoryOrder(site.order)) {
        throw new TraceError("Invalid compiler fence observation");
      }
      continue;
    }
    if (site.kind === "comparison") {
      if (kind !== "comparison" || !comparison || memory || comparison.widthBytes !== site.widthBytes ||
          comparison.predicate !== site.predicate) throw new TraceError("Invalid compiler comparison observation");
      continue;
    }
    // Runtime heap shadow table can emit heapaccess UAF records on ordinary memory-access sites
    if (kind === "heapaccess" &&
        (site.kind === "valueread" || site.kind === "valuewrite" ||
          site.kind === "atomicrmw" || site.kind === "atomiccompareexchange")) {
      const item = HeapAccessSchema.safeParse(heap);
      if (!item.success || memory) throw new TraceError("Invalid compiler heap access");
      continue;
    }
    // The backend logs a zero-extended bit pattern at the original instruction width
    if (kind !== site.kind || memory?.widthBytes !== site.widthBytes ||
        (site.atomic ? memory.atomicity !== "atomic" : memory.atomicity === "atomic") ||
        value === null || value.startsWith("-") || BigInt(value) >= 1n << BigInt(site.widthBytes * 8)) {
      throw new TraceError("Invalid compiler observation");
    }
    if (site.kind === "atomiccompareexchange") {
      if (!atomic || atomic.weak !== site.weak || atomic.successOrder !== compilerMemoryOrder(site.order) || atomic.failureOrder !== compilerMemoryOrder(site.failureOrder)) {
        throw new TraceError("Invalid compiler atomic order");
      }
    } else if (site.kind === "atomicrmw") {
      if (!rmw || rmw.operation !== site.operation || rmw.order !== compilerMemoryOrder(site.order)) {
        throw new TraceError("Invalid compiler atomic order");
      }
    } else if (site.atomic && memory.order !== compilerMemoryOrder(site.order)) {
      throw new TraceError("Invalid compiler atomic order");
    }
  }
}

function matchesRustMutex(site: Extract<CompilerSite, { kind: "rust-mutex" }>, record: NativeObservation): boolean {
  if (!("lockId" in record) || record.size !== "4" || BigInt(record.address) % 4n !== 0n) return false;
  switch (record.kind) {
    case "lock-created": return record.mode === "rust-std-mutex" && !record.handoff;
    case "lock-request": return site.operation === "rust-mutex-lock";
    case "lock-try-request": return site.operation === "rust-mutex-try-lock";
    case "lock-failed": return site.operation === "rust-mutex-try-lock";
    case "lock-acquired": return record.predecessorToken === undefined;
    case "lock-release-start": return record.releaseToken === undefined && record.unowned === undefined;
    case "lock-released": return record.releaseToken === undefined;
    case "lock-observation-end": return record.status === "0";
    default: return false;
  }
}

export function checkMutexJournal(inventory: CompilerInventory, timeline: TraceBundle, native: { text: string; truncated: boolean }): void {
  const sites = new Map(inventory.sites.filter((site) => site.kind === "pthread" || site.kind === "rust-mutex")
    .map((site) => [compilerSiteId(site), site]));
  if (!sites.size && !native.text.includes('"unowned"')) return;
  const siteIds = new Set(timeline.siteMap.map(({ id }) => id));
  const hasWrapMutex = siteIds.has("wl-wrap-mutex-unlock");
  const journal = decodeNativeChannel(native, siteIds, native.truncated);
  if (journal.status === "invalid") return;
  // Match each retained mutex record to the operation certified at its site
  for (const record of journal.records) {
    const site = sites.get(record.site);
    const wrappedUnlock = hasWrapMutex && (record.site === "wl-wrap-mutex-unlock" ||
      (site?.kind === "pthread" && site.operation === "pthread_mutex_unlock"));
    if ((record.kind === "lock-release-start" && record.unowned &&
          !(wrappedUnlock || (site?.kind === "pthread" && (site.closedUnlockSite || (site.peerClosedSite && site.operation === "pthread_mutex_unlock"))))) ||
        (site && !(site.kind === "pthread" ? matchesPthreadRecord(site, record, hasWrapMutex) : matchesRustMutex(site, record)))) {
      throw new TraceError(site?.kind === "rust-mutex"
        ? "Invalid compiler Rust mutex journal observation" : "Invalid compiler pthread journal observation");
    }
  }
}
