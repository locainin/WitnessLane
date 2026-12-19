// Evaluates the native channels linked to a validated recording
// Wraps retained witnesses without substituting preview event IDs
// Separates a qualified positive from incomplete capture coverage

import type { WaitSamplingFailure } from "../wait/native/analysis";
import { reviewWaitReportCycles, type MutexCustodyFailure } from "../mutex/native/custody";
import { completedLockRequests, decodeNativeChannel, type NativeJournal } from "../journal/records";
import { compilerSkippedSiteId, isPthreadOperation, isRustAllocatorOperation, isRustIndirectCall, isRustMutexOperation, type SkippedCompilerSite } from "../capture/compiler-inventory";
import { heapChecks } from "../heap/recorded/checks";
import { moduleCoverage, type ModuleCoverageGap } from "../coverage/module";
import { describeProcessBoundaryCoverage, evidenceAuthority } from "../authority";
import { recordedBuildCoversUnits } from "../recording/build-receipt";
import { cPreflightQualified } from "../coverage/c-preflight";
import { assessRetainedNativeWaitSample, type NativeRecordingBundle } from "../recording/native";
import { analyzeRecordedDataRaces } from "../race/recorded/analyze";
import { recordedMutexJournalAnalysis } from "../mutex/recorded/journal";
import { checkOutcome, finding, heapCheckIds, systemChecks, unavailable, type CheckId } from "./check-registry";
import type { ValidatedTrace } from "../trace";

const waitFailureReasons: Record<WaitSamplingFailure, string> = {
  "no-qualified-wait": "No qualified stopped-state mutex snapshot was retained; the sampling stage is unknown.",
  "unsupported-host": "Stopped-state sampling is unavailable on this host.",
  "journal-limit": "The native mutex journal reached the retention limit during wait sampling.",
  "sample-failed": "Stopped-state sampling failed or could not verify a candidate wait cycle.",
  "no-mutex-records": "No mutex records were retained; ownership and waiting could not be reconstructed. Instrumented sites may not have executed.",
  "invalid-journal": "The native mutex journal could not be decoded, so waiting and ownership were not assessed.",
  "incomplete-mutex-history": "The native mutex history could not establish a consistent current state, so waiting and ownership were not assessed.",
  "no-futex-sleeper": "No thread was observed sleeping in a futex before a stopped-state sample could be taken.",
  "no-candidate-cycle": "The sampled mutex history did not contain a candidate wait cycle.",
  "snapshot-rejected": "A stopped-state snapshot was taken, but it did not verify a supported mutex wait cycle.",
  "candidate-custody-unqualified": "A candidate mutex cycle was rejected before stopped-state sampling.",
  "snapshot-custody-unqualified": "A stopped-state cycle was rejected.",
};

function waitCustodyReason(failure: WaitSamplingFailure | undefined, evidence: NativeRecordingBundle | undefined,
  journal: NativeJournal | null | undefined, failures: ReadonlyMap<string, MutexCustodyFailure>, trace: ValidatedTrace): string | null {
  const rejected = evidence?.waitCustodyRejection;
  if (!rejected || (failure !== "candidate-custody-unqualified" && failure !== "snapshot-custody-unqualified")) return null;
  const prefix = failure === "candidate-custody-unqualified" ? "A candidate mutex cycle was rejected before stopped-state sampling"
    : "A stopped-state cycle was rejected";
  // A final journal can include later proof, so unresolved details are not displayed
  const verified = journal?.status === "valid" && rejected.mutexes.every(({ pid, lockId, address, site, reason, reasonSite }) => {
    const failure = failures.get(`${pid}:${lockId}`);
    return failure?.reason === reason && failure.site === reasonSite && journal.records.some((item) =>
      item.kind === "lock-created" && item.pid === String(pid) && item.lockId === lockId && item.address === address && item.site === site);
  });
  if (!verified) return "The sampler reported a mutex custody rejection, but its details could not be verified from the retained journal.";
  const mutexes = rejected.mutexes.map(({ pid, lockId, address, site, reason, reasonSite }) => {
    const location = trace.bundle.siteMap.find(({ id }) => id === reasonSite);
    const line = location?.original?.range.startLine ?? location?.range.startLine;
    const where = line ? `${location?.original ? "original" : "compiled"} line ${line}` : `site ${reasonSite}`;
    const why = {
      "missing-custody-proof": "storage lifetime and complete pointer observation were not established",
      "operation-mismatch": "an observed operation disagreed with the compiler-verified custody proof",
      "destruction-failed": "destruction failed and the lifetime of the Rust storage could no longer be established",
    }[reason];
    return `mutex ${lockId} (process ${pid}, address ${address}, site ${site}): ${why} at ${where}`;
  }).join("; ");
  const omitted = rejected.omitted ? `; the sampler reported ${rejected.omitted} more` : "";
  return `${prefix}: ${mutexes}${omitted}.`;
}

type SourceSkip = SkippedCompilerSite & { siteId: string };
type Outcome = ReturnType<typeof checkOutcome>;

function withCoverageGap(current: Outcome | undefined, gap: Pick<ModuleCoverageGap, "reason" | "sourceSiteIds">): Outcome {
  const reason = [current?.reason, gap.reason].filter(Boolean).join(" ");
  return { ...checkOutcome(current?.findings ?? [], current?.evaluatedOccurrences ?? 0, reason),
    ...(current?.excludedAccessSites ? { excludedAccessSites: current.excludedAccessSites } : {}),
    ...(current?.occurrenceKind ? { occurrenceKind: current.occurrenceKind } : {}),
    sourceSiteIds: [...new Set([...(current?.sourceSiteIds ?? []), ...gap.sourceSiteIds])] };
}

const rustWaitOperations = {
  "rust-mutex-lock": "Mutex::lock",
  "rust-mutex-try-lock": "Mutex::try_lock",
  "rust-condvar-wait": "condition variable wait",
  "rust-mutex-guard-escape": "mutex guard escape",
  "rust-mutex-indirect": "indirect call",
} as const;

function skippedCoverage(trace: ValidatedTrace, skipped: readonly SourceSkip[], sites: ReadonlySet<string>) {
  const first = skipped.find((site) => site.reason !== "not-selected") ?? skipped[0];
  const location = first && trace.bundle.siteMap.find(({ id }) => id === first.siteId);
  const line = location?.original?.range.startLine ?? location?.range.startLine ?? first?.line;
  const where = line ? `at ${location?.original ? "original" : "compiled"} line ${line}` : "with source location unavailable";
  const operation = first && (isRustMutexOperation(first.operation) ? rustWaitOperations[first.operation] : first.operation);
  const reason = first ? isRustIndirectCall(first.operation)
    ? `Rust indirect call ${where} has an unresolved target; its memory and synchronization effects are unknown.`
    : `${first.language === "rust" ? "Rust" : "C"} ${operation} ${where} was not instrumented (${first.reason}). Execution is unknown.` : null;
  const sourceSiteIds = [...(first ? [first] : []), ...skipped.filter((site) => site !== first)]
    .map(({ siteId }) => siteId).filter((id) => sites.has(id)).slice(0, 3);
  return { first, reason, sourceSiteIds };
}

// A site in the inventory only proves instrumentation. Require executed, source-mapped sites
function mixedSitesExecuted(trace: ValidatedTrace): boolean {
  const executed = new Set(trace.orderedEvents.map(({ siteId }) => siteId));
  const languages = new Set(trace.bundle.siteMap.filter((site) =>
    site.original?.sourceId === "original" && site.sourceId === site.language && executed.has(site.id))
    .map(({ language }) => language));
  return languages.has("c") && languages.has("rust");
}

export function recordedSystemChecks(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  evidenceIncomplete: boolean, moduleGap?: ModuleCoverageGap | null) {
  const authority = evidenceAuthority(trace, evidence);
  const processAssessment = authority.assessment;
  if (processAssessment.reasons.includes("observed-boundary")) {
    const withheld = unavailable("incomplete", "A process boundary was observed; native analysis evidence is retained as diagnostics.");
    return { checks: systemChecks({ "heap-use-after-free": withheld, "double-free": withheld, "invalid-free": withheld,
      "data-race": withheld, "invalid-mutex-operation": withheld, "mutex-deadlock": withheld }), diagnostics: [], journal: null };
  }
  evidence = authority.bound;
  const resolvedModuleGap = moduleGap === undefined ? moduleCoverage(trace, evidence) : moduleGap;
  const sites = new Set(trace.bundle.siteMap.map(({ id }) => id));
  const sampled = evidence ? assessRetainedNativeWaitSample(evidence) : undefined;
  const reports = evidence?.reports.filter(({ kind }) => kind === "active-wait-cycle").flatMap(({ id, raw }) =>
    reviewWaitReportCycles(trace, evidence, raw).map((_, cycleIndex) =>
      finding("mutex-deadlock", `${id}:${cycleIndex}`, "Current mutex wait cycle", [], { reportId: id, cycleIndex }))) ?? [];
  const cycles = [...reports, ...(sampled?.kind === "cycle" && evidence?.waitSnapshot ? sampled.cycles.map((cycle, index) =>
    finding("mutex-deadlock", `wait-snapshot:${evidence.waitSnapshot!.sha256}:${index}`, "Current mutex wait cycle", [],
      { siteIds: [...new Set(cycle.edges.flatMap((edge) => [edge.requestSite, edge.acquisitionSite]))],
        detail: { kind: "wait-cycle", cycle } })) : [])];
  const journal = evidence?.rawChannels?.native;
  // Coverage, custody, and misuse checks share the validated journal
  const decoded = journal && decodeNativeChannel(journal, sites);
  const race = analyzeRecordedDataRaces(trace, evidence);
  const raceReason = `${race.reason} Observed accesses: ${race.observedAccesses}.`;
  const raceOutcome = race.status === "finding" ? checkOutcome(race.findings.map((item) =>
    finding("data-race", JSON.stringify([item.firstEventId, item.secondEventId]), "Unordered conflicting accesses",
      [item.firstEventId, item.secondEventId], { siteIds: [item.firstSite, item.secondSite] })), race.evaluatedOccurrences, raceReason)
    : unavailable(race.status, raceReason, race.evaluatedOccurrences);
  const raceResult = race.occurrenceKind ? { ...raceOutcome, occurrenceKind: race.occurrenceKind } : raceOutcome;
  const waitFailure = evidence?.waitSamplingFailure;
  const { pthread, failures, mutex, findings: journalFindings, withheld } = recordedMutexJournalAnalysis(trace, evidence, decoded);
  const unqualified = new Set(failures.keys());
  const mutexSkipped = skippedCoverage(trace, pthread.skipped, sites);
  const waitSkipped = skippedCoverage(trace, (evidence?.compilerInventory?.skipped ?? []).flatMap((site, index) =>
    isPthreadOperation(site.operation) || (isRustMutexOperation(site.operation) && !isRustIndirectCall(site.operation))
      ? [{ ...site, siteId: compilerSkippedSiteId(site, index) }] : []), sites);
  const unobserved = pthread.sites.size - pthread.observed.size;
  const coverageReason = pthread.sites.size
    ? `${pthread.observed.size} of ${pthread.sites.size} instrumented pthread sites have retained journal records${unobserved ? "; other sites have no retained records" : ""}.`
    : null;
  const mutexFindings = journalFindings.map(({ checkId, id, title, creationSite, operationSite, lockId, mode, address, tid, statusCode,
    pid, sequence, subtype, owner: recordedOwner, ownerRelease: recordedRelease }) => {
    const owner = unqualified.has(`${pid}:${lockId}`) ? undefined : recordedOwner;
    const ownerRelease = owner ? recordedRelease : undefined;
    return finding(checkId, id, title, [], {
      siteIds: [...new Set([creationSite, operationSite, ...(owner ? [owner.site] : []), ...(ownerRelease ? [ownerRelease.site] : [])])],
      detail: { kind: "mutex", instance: lockId, mode, address, tid, operationSite, creationSite, statusCode, sequence, subtype,
        ...(owner ? { owner } : {}), ...(ownerRelease ? { ownerRelease } : {}) },
    });
  });
  const reason = [!mutex ? "No native mutex journal is available." : mutex.status === "not-assessed" ? null : mutex.reason,
    withheld ? "A retained mutex finding lacks qualified mutex custody or lifetime." : null,
    mutexSkipped.reason, coverageReason].filter(Boolean).join(" ");
  const mutexEvaluated = (mutex?.evaluatedOperations ?? 0) - withheld;
  const mutexCheck = mutexFindings.length ? checkOutcome(mutexFindings, mutexEvaluated, reason || null)
    : mutexSkipped.first ? unavailable(mutexSkipped.first.reason === "not-selected" ? "incomplete" : "unsupported", reason, mutexEvaluated)
    : !mutex ? unavailable("unsupported", reason)
    : mutex.status === "not-assessed" ? unavailable("not-run", reason || "No mutex journal records were retained; capture coverage is unknown.")
    : checkOutcome([], mutexEvaluated, reason || null);
  const lacksMutex = decoded?.status === "valid" && !decoded.records.some((record) => "lockId" in record);
  const mutexSites = pthread.sites.size > 0 || evidence?.compilerInventory?.sites.some((site) => site.kind === "rust-mutex") || trace.bundle.siteMap.some(({ label }) =>
    label === "lock-init" || label === "lock-request" || label === "lock-release" || label === "lock-destroy");
  const missingMutex = mutexSites && (!journal || lacksMutex);
  // A short target can finish between the empty sample and the final journal drain
  const retainedAfterSample = waitFailure === "no-mutex-records" && decoded?.status === "valid" && !lacksMutex;
  const historicalWait = !!evidence?.reports.some(({ kind }) => kind === "active-wait-cycle") && !cycles.length;
  const custodyReason = waitCustodyReason(waitFailure, evidence, decoded, failures, trace);
  const waitReason = historicalWait ? "A retained wait report lacks qualified mutex ownership."
    : retainedAfterSample ? "Mutex records were retained, but no stopped-state mutex snapshot was verified."
    : custodyReason ? custodyReason
    : waitFailure && waitFailure !== "no-qualified-wait" ? waitFailureReasons[waitFailure]
    : decoded?.status === "invalid" ? waitFailureReasons["invalid-journal"]
    : decoded?.status === "incomplete" ? waitFailureReasons["incomplete-mutex-history"]
    : missingMutex ? journal ? waitFailureReasons["no-mutex-records"] : "The native mutex journal is unavailable; instrumented sites may not have executed."
    : waitFailure ? waitFailureReasons[waitFailure] : "No qualified stopped-state mutex snapshot was retained.";
  const waitCheck = cycles.length ? checkOutcome(cycles, cycles.length,
    ["The retained stopped-state cycles were evaluated. Other waits may be missing.", waitSkipped.reason].filter(Boolean).join(" "))
    : sampled?.kind === "sampled" ? { ...unavailable("incomplete",
      [`A stopped sample verified ${sampled.assessedWaits} mutex wait ${sampled.assessedWaits === 1 ? "relationship" : "relationships"}.`,
        `Other thread waits may be missing; ${sampled.otherThreads} ${sampled.otherThreads === 1 ? "thread was not assessed as a waiter" : "threads were not assessed as waiters"}.`,
        waitSkipped.reason].filter(Boolean).join(" "), sampled.assessedWaits),
      occurrenceKind: "sampled-mutex-wait-edges" as const }
    : journal?.truncated ? unavailable("incomplete", ["The native mutex journal was truncated; no complete wait snapshot was retained.", waitSkipped.reason].filter(Boolean).join(" "))
    : waitSkipped.first ? unavailable(waitSkipped.first.reason === "not-selected" ? "incomplete" : "unsupported", [waitSkipped.reason, waitReason].filter(Boolean).join(" "))
    : unavailable(waitFailure === "unsupported-host" ? "unsupported" :
      evidenceIncomplete || historicalWait || (waitFailure && !["no-qualified-wait", "no-futex-sleeper", "no-candidate-cycle"].includes(waitFailure)) || decoded?.status === "invalid" || decoded?.status === "incomplete" || missingMutex
        ? "incomplete" : "not-run", waitReason);
  const preflightGap = evidence && !cPreflightQualified(trace, evidence)
    ? "C semantic preflight evidence is missing or incomplete; C observations may be unobserved." : null;
  const processGap = !authority.processComplete ? [
    "Build or launch observation is missing, incomplete, or inconsistent; process boundary coverage could not be established. Native analysis evidence is retained as diagnostics.",
    describeProcessBoundaryCoverage(processAssessment),
    preflightGap,
  ].filter(Boolean).join(" ") : preflightGap;
  const heap = evidence?.compilerObserver ? heapChecks(trace, evidence.rawChannels, evidence) : {};
  const allocatorSkipped = skippedCoverage(trace, (evidence?.compilerInventory?.skipped ?? []).flatMap((site, index) =>
    isRustAllocatorOperation(site.operation) ? [{ ...site, siteId: compilerSkippedSiteId(site, index) }] : []), sites);
  if (allocatorSkipped.reason) for (const id of heapCheckIds) heap[id] = withCoverageGap(heap[id], {
    reason: `Rust allocator domain and allocation layout are not qualified. ${allocatorSkipped.reason}`,
    sourceSiteIds: allocatorSkipped.sourceSiteIds });
  const indirect = skippedCoverage(trace, (evidence?.compilerInventory?.skipped ?? []).flatMap((site, index) =>
    isRustIndirectCall(site.operation) ? [{ ...site, siteId: compilerSkippedSiteId(site, index) }] : []), sites);
  const gaps = [...(indirect.reason ? [{ reason: indirect.reason, sourceSiteIds: indirect.sourceSiteIds }] : []), ...(resolvedModuleGap ? [resolvedModuleGap] : [])];
  for (const gap of gaps) for (const id of heapCheckIds) heap[id] = withCoverageGap(heap[id], gap);
  const candidates: Partial<Record<CheckId, Outcome>> = {
    ...heap,
    "data-race": gaps.reduce((value, gap) => withCoverageGap(value, gap),
      race.excludedAccessSites ? { ...raceResult, excludedAccessSites: race.excludedAccessSites } : raceResult),
    "invalid-mutex-operation": gaps.reduce((value, gap) => withCoverageGap(value, gap),
      mutexSkipped.sourceSiteIds.length ? { ...mutexCheck, sourceSiteIds: mutexSkipped.sourceSiteIds } : mutexCheck),
    "mutex-deadlock": gaps.reduce((value, gap) => withCoverageGap(value, gap),
      waitSkipped.sourceSiteIds.length ? { ...waitCheck, sourceSiteIds: waitSkipped.sourceSiteIds } : waitCheck),
  };
  // Admit positive findings solely through the canonical authority table
  const diagnostics: ReturnType<typeof finding>[] = [];
  const coverageGaps = { moduleGap: !!resolvedModuleGap };
  // A missing whole-process profile must not erase work on the retained events.
  // Restrict the diagnostic to supervised, complete observations of both source units
  const observedMixed = authority.tier === "closed" && (authority.processComplete ||
    (processAssessment.reasons.length === 1 && processAssessment.reasons[0] === "missing-profile")) &&
    !preflightGap && !gaps.length &&
    evidence?.observationProfile === "observe" && !evidence.captureOptions?.focus &&
    evidence.buildReceipt && recordedBuildCoversUnits(evidence.buildReceipt, ["c", "rust"]) &&
    trace.bundle.supervisor.termination === "exited" && trace.bundle.supervisor.code === "0" &&
    mixedSitesExecuted(trace);
  const trustedProcess = (id: CheckId, outcome: Outcome): Outcome => {
    const admission = authority.admits(id, coverageGaps);
    if (!processGap) {
      if (outcome.status === "finding" && admission !== "authoritative") {
        if (evidence && admission === "process-unproved") {
          for (const item of outcome.findings) diagnostics.push({ ...item, qualification: "process-unproved" as const });
        }
        return { ...unavailable("incomplete", outcome.reason ?? "Coverage gap prevents authoritative admission."),
          ...(outcome.sourceSiteIds ? { sourceSiteIds: outcome.sourceSiteIds } : {}) };
      }
      // Keep detector status intact. A finished lock history describes activity
      // even when the target never blocked long enough for a wait sample
      if (observedMixed && !evidenceIncomplete && outcome.status === "incomplete" &&
          (outcome.evaluatedOccurrences > 0 || (id === "data-race" && race.disjointAccesses))) {
        return { ...outcome, reason: `Both C and Rust executed. ${outcome.reason}` };
      }
      if (observedMixed && !evidenceIncomplete && id === "mutex-deadlock" && outcome.status === "not-run" && decoded) {
        const requests = completedLockRequests(decoded);
        if (requests) return { ...outcome, reason: `Both C and Rust executed. Completed lock requests: ${requests}. ${outcome.reason}` };
      }
      return outcome;
    }
    if (outcome.status === "finding" && admission === "authoritative") {
      const detail = describeProcessBoundaryCoverage(processAssessment);
      const note = [
        outcome.reason,
        detail ? `Whole-process coverage is partial: ${detail}` : null,
        preflightGap,
      ].filter(Boolean).join(" ");
      return { ...outcome, reason: note };
    }
    if (evidence && outcome.findings.length && admission === "process-unproved") {
      for (const item of outcome.findings) diagnostics.push({ ...item, qualification: "process-unproved" as const });
    }
    const observed = observedMixed && !outcome.findings.length && outcome.evaluatedOccurrences > 0
      ? `Recorded scope only (${outcome.evaluatedOccurrences} evaluated). Both C and Rust executed. No whole-process verdict.` : null;
    const diagnostic = observed ?? (!outcome.findings.length && outcome.evaluatedOccurrences === 0 ? outcome.reason : null);
    return { ...unavailable("incomplete", `${processGap}${diagnostic ? ` Unqualified diagnostic: ${diagnostic}` : ""}`),
      ...(outcome.sourceSiteIds ? { sourceSiteIds: outcome.sourceSiteIds } : {}) };
  };
  const results: Partial<Record<CheckId, Outcome>> = {};
  for (const [id, outcome] of Object.entries(candidates) as Array<[CheckId, Outcome | undefined]>) {
    if (outcome) results[id] = trustedProcess(id, outcome);
  }
  if (processGap) for (const id of heapCheckIds) results[id] ??= unavailable("incomplete", processGap);
  const checks = systemChecks(results);
  return { checks, diagnostics, journal: decoded };
}
