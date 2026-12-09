// Evaluates heap lifetime misuse from source-linked allocation generations
// Requires qualified provenance and observed release completion for findings
// Keeps unknown ordering, unsupported allocators and lost events incomplete

import { HeapEvidenceSchema, maximumHeapEdges, type HeapAllocation, type HeapFreeAttempt,
  type HeapFreeComplete, type HeapAccess, type HeapFinding, type HeapFindingReason, type HeapRuleId, type HeapRuleResult } from "./evidence";
import { heapPath, heapReaches, heapThreadPath, maximumHeapOrderingWork, prepareHeapOrder } from "./order";
import { checkHeapOverlap } from "./overlap";
import { freezeSnapshot } from "../trace/snapshot";
import { heapCheckIds } from "../review/check-registry";
import { MAX_TRACE_EVENTS } from "../recording/input";

const maximumFindings = 1024;
interface State { readonly rule: HeapRuleId; readonly findings: HeapFinding[]; evaluated: number; incomplete: boolean; reason: string | null }
interface Release { readonly attempt: HeapFreeAttempt; readonly completion: HeapFreeComplete; readonly evidence: readonly string[] }
interface LocalReleases { readonly threadId: string; readonly segment: string; readonly firstAttempt: Release;
  readonly firstCompletion: Release }
interface WorkBudget { remaining: number; firstUnassessed: string | null }
export interface HeapEvaluation { readonly rule: HeapRuleId; readonly eventId: string; readonly finding: boolean;
  readonly releaseEventId: string | null }
export interface HeapAnalysis { readonly runId: string | null; readonly rules: readonly HeapRuleResult[];
  readonly evaluations: readonly HeapEvaluation[] }

function localReleaseIndex(releases: ReadonlyMap<string, readonly Release[]>): Map<string, LocalReleases> {
  const index = new Map<string, LocalReleases>();
  for (const [id, entries] of releases) {
    const first = entries[0];
    // A continuous single-thread segment gives every release a complete local order
    if (!first || entries.some(({ attempt, completion }) => attempt.threadId !== first.attempt.threadId ||
        attempt.segment !== first.attempt.segment || completion.segment !== first.attempt.segment)) continue;
    let firstAttempt = first;
    let firstCompletion = first;
    for (const release of entries) {
      if (BigInt(release.attempt.sequence) < BigInt(firstAttempt.attempt.sequence)) firstAttempt = release;
      if (BigInt(release.completion.sequence) < BigInt(firstCompletion.completion.sequence)) firstCompletion = release;
    }
    index.set(id, { threadId: first.attempt.threadId, segment: first.attempt.segment, firstAttempt, firstCompletion });
  }
  return index;
}

function layoutsMatch(allocation: HeapAllocation, attempt: HeapFreeAttempt): boolean | null {
  const original = allocation.heap.layout;
  const supplied = attempt.heap.layout;
  if (!original && !supplied) return allocation.heap.allocator === "c-malloc" ? true : null;
  if (!original || !supplied) return null;
  return original.size === supplied.size && original.alignment === supplied.alignment;
}

function resultFor(state: State): HeapRuleResult {
  const status = state.incomplete ? "incomplete" : state.findings.length ? "findings" : state.evaluated ? "no-witness" : "not-assessed";
  return { rule: state.rule, status, findings: state.findings, evaluated: state.evaluated,
    reason: state.incomplete ? state.reason ?? "Required heap evidence is incomplete." : null };
}

export function analyzeHeapEvidence(value: unknown): HeapAnalysis {
  const finish = (result: HeapAnalysis): HeapAnalysis => { freezeSnapshot(result); return result; };
  const invalid = (reason: string): HeapAnalysis => finish({ runId: null, evaluations: [], rules: heapCheckIds.map((rule) =>
    ({ rule, status: "invalid", findings: [], evaluated: 0, reason })) });
  const oversizedEvents = value !== null && typeof value === "object" && "events" in value &&
    Array.isArray(value.events) && value.events.length > MAX_TRACE_EVENTS;
  const oversizedEdges = value !== null && typeof value === "object" && "edges" in value &&
    Array.isArray(value.edges) && value.edges.length > maximumHeapEdges;
  if (oversizedEvents || oversizedEdges) {
    const reason = oversizedEvents ? "The heap event bound was reached." : "The heap ordering edge bound was reached.";
    return finish({ runId: null, evaluations: [], rules: heapCheckIds.map((rule) =>
      ({ rule, status: "incomplete", findings: [], evaluated: 0, reason })) });
  }
  const parsed = HeapEvidenceSchema.safeParse(value);
  if (!parsed.success) return invalid("The heap evidence is invalid.");
  const input = parsed.data;
  const prepared = prepareHeapOrder(input);
  if (prepared.status === "invalid") return invalid(prepared.reason);
  const order = prepared.order;
  const states = new Map<HeapRuleId, State>(heapCheckIds.map((rule) => [rule, { rule, findings: [], evaluated: 0, incomplete: false, reason: null }]));
  const uaf = states.get("heap-use-after-free")!;
  const doubled = states.get("double-free")!;
  const invalidFree = states.get("invalid-free")!;
  const evaluations: HeapEvaluation[] = [];
  const evaluated = (rule: HeapRuleId, eventId: string, finding: boolean, releaseEventId: string | null = null): void => {
    evaluations.push({ rule, eventId, finding, releaseEventId });
  };
  const mark = (state: State, reason: string): void => { state.incomplete = true; state.reason ??= reason; };
  const markAll = (reason: string): void => { for (const state of states.values()) mark(state, reason); };
  const markLimit = (state: State, reason: string): void => {
    state.incomplete = true;
    state.reason = state.reason ? `${state.reason} ${reason}` : reason;
  };
  if (!input.coverage.allocations || !input.coverage.deallocations || !input.coverage.provenance || !input.coverage.ordering) {
    markAll("Allocation, release, provenance, or ordering coverage is incomplete.");
  }
  if (!input.coverage.accesses) mark(uaf, "Access-attempt coverage is incomplete.");
  if (order.validationGap) for (const state of states.values()) {
    markLimit(state, `Heap generation ordering validation was exhausted; operations from ${order.validationGap.firstEventId} through ${order.validationGap.lastEventId} and their generations were not fully assessed.`);
  }
  // Release qualification, repeated releases and accesses have independent work limits
  const releaseBudget: WorkBudget = { remaining: maximumHeapOrderingWork, firstUnassessed: null };
  const doubleBudget: WorkBudget = { remaining: maximumHeapOrderingWork, firstUnassessed: null };
  const accessBudget: WorkBudget = { remaining: maximumHeapOrderingWork, firstUnassessed: null };
  const path = (before: string, after: string, budget: { remaining: number }): readonly string[] | null =>
    heapPath(order, before, after, budget);
  const reaches = (before: string, after: string, budget: { remaining: number }): boolean =>
    heapReaches(order, before, after, budget);
  const qualifiedPath = (before: string, after: string, eventId: string, budget: WorkBudget): readonly string[] | null => {
    // These local comparisons run a constant number of times per retained operation
    const local = heapThreadPath(order, before, after);
    if (local !== null) return local === false ? null : local;
    const result = budget.remaining < 0 ? null : path(before, after, budget);
    if (budget.remaining < 0) budget.firstUnassessed ??= eventId;
    return result;
  };
  const qualifiedReaches = (before: string, after: string, eventId: string, budget: WorkBudget): boolean => {
    const local = heapThreadPath(order, before, after);
    if (local !== null) return local !== false;
    const result = budget.remaining < 0 ? false : reaches(before, after, budget);
    if (budget.remaining < 0) budget.firstUnassessed ??= eventId;
    return result;
  };
  const attempts = input.events.filter((event): event is HeapFreeAttempt => event.kind === "heapfreeattempt");
  const completions = input.events.filter((event): event is HeapFreeComplete => event.kind === "heapfreecomplete");
  const accesses = input.events.filter((event): event is HeapAccess => event.kind === "heapaccess");
  const firstAttempts = new Map<string, { first: HeapFreeAttempt; local: boolean }>();
  for (const attempt of attempts) {
    const id = attempt.heap.allocationId;
    if (!id) continue;
    const group = firstAttempts.get(id);
    if (!group) firstAttempts.set(id, { first: attempt, local: true });
    else {
      if (group.first.threadId !== attempt.threadId || group.first.segment !== attempt.segment) group.local = false;
      if (BigInt(attempt.sequence) < BigInt(group.first.sequence)) group.first = attempt;
    }
  }
  const firstLocalAttempt = (id: string, operation: HeapFreeAttempt | HeapAccess): boolean => {
    const group = firstAttempts.get(id);
    return !group || (group.local && group.first.threadId === operation.threadId &&
      group.first.segment === operation.segment && BigInt(group.first.sequence) >= BigInt(operation.sequence));
  };
  const qualifiedAttempts = new Set<string>();
  const completionByAttempt = new Map<string, HeapFreeComplete | null>();
  for (const completion of completions) {
    const attempt = order.events.get(completion.heap.attemptId);
    if (!attempt) { markAll("A release completion has no retained attempt."); continue; }
    if (attempt.kind !== "heapfreeattempt" || completionByAttempt.has(attempt.id) ||
        completion.threadId !== attempt.threadId || BigInt(completion.sequence) <= BigInt(attempt.sequence)) {
      return invalid("A release completion has contradictory identity or order.");
    }
    if (attempt.siteId && completion.siteId && attempt.siteId !== completion.siteId) {
      return invalid("A release completion refers to a different source site.");
    }
    if ((attempt.heap.operation === "realloc") !== (completion.heap.released !== undefined)) {
      return invalid("A release completion has an incompatible operation outcome.");
    }
    if (!attempt.siteId || !completion.siteId) {
      // A completion without its source cannot establish a completed release
      completionByAttempt.set(attempt.id, null);
      markAll("A release completion lacks matching source identity.");
      continue;
    }
    completionByAttempt.set(attempt.id, completion);
  }
  const overlap = Object.values(input.coverage).every(Boolean) ?
    checkHeapOverlap(input, order, prepared.topological, completionByAttempt) : null;
  if (overlap?.status === "invalid") return invalid("Live libc allocation ranges overlap in a complete heap history.");
  const generationUnverified = (id: string): boolean => !!order.validationGap?.generations.has(id) ||
    (overlap?.status === "incomplete" && overlap.generations.has(id));
  const releases = new Map<string, Release[]>();
  const creationByAttempt = new Map<string, readonly string[]>();
  for (const attempt of attempts) {
    if (attempt.heap.allocationId && generationUnverified(attempt.heap.allocationId)) continue;
    if (attempt.heap.address === "0" && attempt.heap.allocationId === null && attempt.heap.allocator === "c-malloc") {
      if (attempt.heap.operation !== "realloc") invalidFree.evaluated++;
      continue;
    }
    if (attempt.heap.provenance) {
      if (!attempt.heap.allocator || !attempt.siteId) { mark(invalidFree, "A non-heap release lacks allocator or source evidence."); continue; }
      invalidFree.evaluated++;
      invalidFree.findings.push({ rule: "invalid-free", engine: "witnesslane-heap", runId: input.runId,
        allocationId: null, allocationEventId: null, releaseEventId: null, attemptEventId: attempt.id,
        allocationSiteId: null, releaseSiteId: null, attemptSiteId: attempt.siteId, address: attempt.heap.address,
        reasons: [`${attempt.heap.provenance}-pointer`], orderingEvidence: [] });
      continue;
    }
    if (attempt.heap.allocationId === null) {
      // Without provenance, inferring an interior pointer from a historical allocation is sound only when
      // allocation and deallocation coverage are complete so unobserved frees/reuses cannot be missed.
      if (input.coverage.allocations && input.coverage.deallocations &&
          attempt.heap.allocator === "c-malloc" && attempt.heap.operation !== "realloc" &&
          attempt.heap.address !== "0" && attempt.siteId) {
        const pointer = BigInt(attempt.heap.address);
        let containing: { allocation: HeapAllocation; evidence: readonly string[] } | null = null;
        let ambiguous = false;
        for (const candidate of order.allocations.values()) {
          if (candidate.heap.allocator !== "c-malloc" || !candidate.siteId ||
              generationUnverified(candidate.heap.allocationId)) continue;
          const base = BigInt(candidate.heap.address);
          const end = base + BigInt(candidate.heap.size);
          if (pointer <= base || pointer >= end) continue;
          const afterAlloc = qualifiedPath(candidate.id, attempt.id, attempt.id, releaseBudget);
          if (!afterAlloc) continue;
          // Ensure no prior release (resolved or unresolved) or overlapping allocation could have retired this allocation
          let maybeRetired = attempts.some((other) => other.id !== attempt.id &&
            (other.heap.allocationId === candidate.heap.allocationId ||
              (other.heap.allocationId === null && other.heap.address !== "0" && !other.heap.provenance)) &&
            !qualifiedReaches(attempt.id, other.id, other.id, releaseBudget));
          if (!maybeRetired) {
            for (const other of order.allocations.values()) {
              if (other.id === candidate.id) continue;
              const otherBase = BigInt(other.heap.address);
              const otherEnd = otherBase + BigInt(other.heap.size);
              if (otherEnd <= base || otherBase >= end) continue;
              if (!qualifiedReaches(other.id, candidate.id, candidate.id, releaseBudget) &&
                  !qualifiedReaches(attempt.id, other.id, other.id, releaseBudget)) {
                maybeRetired = true;
                break;
              }
            }
          }
          if (maybeRetired) continue;
          if (containing) { ambiguous = true; break; }
          containing = { allocation: candidate, evidence: afterAlloc };
        }
        if (containing && !ambiguous) {
          invalidFree.evaluated++;
          evaluated("invalid-free", attempt.id, true);
          invalidFree.findings.push({ rule: "invalid-free", engine: "witnesslane-heap", runId: input.runId,
            allocationId: containing.allocation.heap.allocationId, allocationEventId: containing.allocation.id,
            releaseEventId: null, attemptEventId: attempt.id,
            allocationSiteId: containing.allocation.siteId, releaseSiteId: null, attemptSiteId: attempt.siteId,
            address: attempt.heap.address, reasons: ["interior-pointer"], orderingEvidence: containing.evidence });
          continue;
        }
      }
      markAll("A released pointer has unresolved provenance."); continue;
    }
    const allocation = order.allocations.get(attempt.heap.allocationId);
    if (!allocation || !allocation.siteId || !attempt.siteId || !allocation.heap.allocator || !attempt.heap.allocator) {
      markAll("A release has no qualified allocation, allocator, or source identity."); continue;
    }
    const creation = qualifiedPath(allocation.id, attempt.id, attempt.id, releaseBudget);
    if (!creation) { markAll("A release could not be ordered after its allocation."); continue; }
    creationByAttempt.set(attempt.id, creation);
    invalidFree.evaluated++;
    doubled.evaluated++;
    const base = BigInt(allocation.heap.address);
    const pointer = BigInt(attempt.heap.address);
    const end = base + BigInt(allocation.heap.size);
    const layout = layoutsMatch(allocation, attempt);
    const reasons: HeapFindingReason[] = [];
    if (pointer !== base) reasons.push(pointer > base && pointer < end ? "interior-pointer" : "non-base-pointer");
    if (attempt.heap.allocator !== allocation.heap.allocator) reasons.push("allocator-mismatch");
    if (layout === false) reasons.push("layout-mismatch");
    if (layout === null) markAll("An allocator layout is unavailable.");
    if (reasons.length) {
      if (layout !== null) evaluated("invalid-free", attempt.id, true);
      invalidFree.findings.push({ rule: "invalid-free", engine: "witnesslane-heap", runId: input.runId,
        allocationId: allocation.heap.allocationId, allocationEventId: allocation.id, releaseEventId: null, attemptEventId: attempt.id,
        allocationSiteId: allocation.siteId, releaseSiteId: null, attemptSiteId: attempt.siteId,
        address: attempt.heap.address, reasons, orderingEvidence: creation });
      continue;
    }
    if (layout === null) continue;
    evaluated("invalid-free", attempt.id, false);
    qualifiedAttempts.add(attempt.id);
    const completion = completionByAttempt.get(attempt.id);
    if (!completion) {
      mark(uaf, "A release did not retain its completion.");
      mark(doubled, "A release did not retain its completion.");
      continue;
    }
    const completed = qualifiedPath(attempt.id, completion.id, attempt.id, releaseBudget);
    if (!completed) { markAll("A release completion has no qualified ordering."); continue; }
    if (completion.heap.released === false) continue;
    const entries = releases.get(allocation.heap.allocationId) ?? [];
    entries.push({ attempt, completion, evidence: [...creation, ...completed] });
    releases.set(allocation.heap.allocationId, entries);
  }
  const localReleases = localReleaseIndex(releases);
  const recordDouble = (attempt: HeapFreeAttempt, allocation: HeapAllocation, release: Release,
    after: readonly string[]): void => {
    doubled.findings.push({ rule: "double-free", engine: "witnesslane-heap", runId: input.runId,
      allocationId: allocation.heap.allocationId, allocationEventId: allocation.id, releaseEventId: release.attempt.id,
      attemptEventId: attempt.id, allocationSiteId: allocation.siteId, releaseSiteId: release.attempt.siteId,
      attemptSiteId: attempt.siteId, address: attempt.heap.address, reasons: ["repeated-release"],
      orderingEvidence: [...new Set([...release.evidence, ...after])] });
  };
  for (const attempt of attempts) {
    if (!attempt.heap.allocationId) continue;
    if (generationUnverified(attempt.heap.allocationId)) continue;
    const allocation = order.allocations.get(attempt.heap.allocationId);
    if (!allocation || !allocation.siteId || !attempt.siteId || attempt.heap.address !== allocation.heap.address ||
        !allocation.heap.allocator || !attempt.heap.allocator) continue;
    const local = localReleases.get(attempt.heap.allocationId);
    if (local && local.threadId === attempt.threadId && local.segment === attempt.segment) {
      if (BigInt(local.firstCompletion.completion.sequence) < BigInt(attempt.sequence)) {
        if (qualifiedAttempts.has(attempt.id)) evaluated("double-free", attempt.id, true, local.firstCompletion.attempt.id);
        recordDouble(attempt, allocation, local.firstCompletion, [local.firstCompletion.completion.id, attempt.id]);
      } else if (BigInt(local.firstAttempt.attempt.sequence) < BigInt(attempt.sequence)) {
        mark(doubled, "The order of release attempts is unavailable.");
      } else if (qualifiedAttempts.has(attempt.id) && firstLocalAttempt(attempt.heap.allocationId, attempt)) {
        evaluated("double-free", attempt.id, false, local.firstAttempt.attempt.id);
      }
      continue;
    }
    // With no prior candidate, a continuous local history establishes the first release
    if (!local && qualifiedAttempts.has(attempt.id) && firstLocalAttempt(attempt.heap.allocationId, attempt)) {
      evaluated("double-free", attempt.id, false);
    }
    const allocReleases = releases.get(attempt.heap.allocationId) ?? [];
    const releasedAttemptIds = new Set(allocReleases.map((r) => r.attempt.id));
    const attemptCompletion = completionByAttempt.get(attempt.id);
    const attemptIsNonRetainingRelease = qualifiedAttempts.has(attempt.id) &&
      (attempt.heap.operation === "realloc"
        ? attemptCompletion?.heap.released === true
        : attemptCompletion?.heap.released !== false);
    for (const release of allocReleases) {
      if (release.attempt.id === attempt.id) continue;
      if (doubleBudget.remaining < 0) { doubleBudget.firstUnassessed ??= attempt.id; break; }
      const after = path(release.completion.id, attempt.id, doubleBudget);
      if (doubleBudget.remaining < 0) { doubleBudget.firstUnassessed ??= attempt.id; break; }
      if (!after) {
        if (reaches(attempt.id, release.attempt.id, doubleBudget)) {
          if (doubleBudget.remaining < 0) { doubleBudget.firstUnassessed ??= attempt.id; break; }
          continue;
        }
        if (doubleBudget.remaining < 0) { doubleBudget.firstUnassessed ??= attempt.id; break; }
        // Two distinct non-retaining releases of the same allocation generation are always a double-free,
        // even when cross-thread synchronization between the releasing threads is unobserved.
        if (attemptIsNonRetainingRelease) {
          const bothCompleted = releasedAttemptIds.has(attempt.id);
          if (!bothCompleted || release.attempt.id < attempt.id) {
            recordDouble(attempt, allocation, release, creationByAttempt.get(attempt.id) ?? [allocation.id, attempt.id]);
            evaluated("double-free", attempt.id, true, release.attempt.id);
            break;
          }
          continue;
        }
        mark(doubled, "The order of release attempts is unavailable.");
        continue;
      }
      recordDouble(attempt, allocation, release, after);
      if (qualifiedAttempts.has(attempt.id)) evaluated("double-free", attempt.id, true, release.attempt.id);
      // A second release is one finding even when several prior releases survived
      break;
    }
  }
  const doubleAttempts = new Set(doubled.findings.map((finding) => finding.attemptEventId));
  invalidFree.findings.splice(0, invalidFree.findings.length, ...invalidFree.findings.filter((finding) => !doubleAttempts.has(finding.attemptEventId)));
  const recordAccess = (access: HeapAccess, allocation: HeapAllocation, release: Release,
    creation: readonly string[], after: readonly string[]): void => {
    uaf.findings.push({ rule: "heap-use-after-free", engine: "witnesslane-heap", runId: input.runId,
      allocationId: allocation.heap.allocationId, allocationEventId: allocation.id, releaseEventId: release.attempt.id,
      attemptEventId: access.id, allocationSiteId: allocation.siteId, releaseSiteId: release.attempt.siteId,
      attemptSiteId: access.siteId, address: access.heap.address, reasons: ["released-allocation"],
      orderingEvidence: [...new Set([...creation, ...release.evidence, ...after])] });
  };
  for (const access of accesses) {
    if (access.heap.allocationId === null) { mark(uaf, "An access has unresolved pointer provenance."); continue; }
    if (generationUnverified(access.heap.allocationId)) continue;
    const allocation = order.allocations.get(access.heap.allocationId);
    if (!allocation || !allocation.siteId || !access.siteId || !allocation.heap.allocator) {
      mark(uaf, "An access has no qualified allocation, allocator, or source identity."); continue;
    }
    if (!qualifiedReaches(allocation.id, access.id, access.id, accessBudget)) {
      mark(uaf, "An access could not be ordered after its allocation."); continue;
    }
    const start = BigInt(access.heap.address);
    const end = start + BigInt(access.heap.widthBytes);
    const allocationStart = BigInt(allocation.heap.address);
    const allocationEnd = allocationStart + BigInt(allocation.heap.size);
    if (start >= allocationEnd || end <= allocationStart) {
      mark(uaf, "The observed access range does not overlap its allocation."); continue;
    }
    uaf.evaluated++;
    const candidates = releases.get(access.heap.allocationId) ?? [];
    const local = localReleases.get(access.heap.allocationId);
    if (local && local.threadId === access.threadId && local.segment === access.segment) {
      if (BigInt(local.firstCompletion.completion.sequence) < BigInt(access.sequence)) {
        evaluated("heap-use-after-free", access.id, true, local.firstCompletion.attempt.id);
        // Access ran after the release finished in the same unbroken thread segment
        const creation = qualifiedPath(allocation.id, access.id, access.id, accessBudget) ?? [allocation.id, access.id];
        recordAccess(access, allocation, local.firstCompletion, creation, [local.firstCompletion.completion.id, access.id]);
      } else if (BigInt(local.firstAttempt.attempt.sequence) < BigInt(access.sequence)) {
        // Access fell between release start and release end, so its order is uncertain
        mark(uaf, "Access completion or ordering against a release is unavailable.");
      } else if (firstLocalAttempt(access.heap.allocationId, access)) {
        evaluated("heap-use-after-free", access.id, false, local.firstAttempt.attempt.id);
      }
      // Same-thread sequence before the first release attempt means the access finished first
      continue;
    }
    let found = false;
    for (const release of candidates) {
      if (accessBudget.remaining < 0) { accessBudget.firstUnassessed ??= access.id; break; }
      const after = path(release.completion.id, access.id, accessBudget);
      if (accessBudget.remaining < 0) { accessBudget.firstUnassessed ??= access.id; break; }
      if (!after) continue;
      const creation = qualifiedPath(allocation.id, access.id, access.id, accessBudget) ?? [allocation.id, access.id];
      recordAccess(access, allocation, release, creation, after);
      evaluated("heap-use-after-free", access.id, true, release.attempt.id);
      found = true;
      break;
    }
    // A later same-segment event proves the pre-access operation completed before it
    if (!found && candidates.length) {
      const next = order.nextInSegment.get(access.id);
      let completedBeforeAll = next !== undefined;
      if (next !== undefined) {
        for (const release of candidates) {
          if (accessBudget.remaining < 0) { accessBudget.firstUnassessed ??= access.id; completedBeforeAll = false; break; }
          if (!reaches(next, release.attempt.id, accessBudget)) { completedBeforeAll = false; break; }
          if (accessBudget.remaining < 0) { accessBudget.firstUnassessed ??= access.id; completedBeforeAll = false; break; }
        }
      }
      if (completedBeforeAll) {
        if (firstLocalAttempt(access.heap.allocationId, access)) {
          evaluated("heap-use-after-free", access.id, false, candidates[0]!.attempt.id);
        }
      } else {
        mark(uaf, "Access completion or ordering against a release is unavailable.");
      }
    }
    if (!found && !candidates.length && firstLocalAttempt(access.heap.allocationId, access)) {
      evaluated("heap-use-after-free", access.id, false);
    }
  }
  if (releaseBudget.firstUnassessed) for (const state of states.values()) {
    markLimit(state, `Heap release ordering was exhausted; some release events from ${releaseBudget.firstUnassessed} through ${attempts.at(-1)?.id} were not fully assessed.`);
  }
  if (doubleBudget.firstUnassessed) markLimit(doubled,
    `Repeated-release ordering was exhausted; some attempts from ${doubleBudget.firstUnassessed} through ${attempts.at(-1)?.id} were not fully assessed.`);
  if (accessBudget.firstUnassessed) markLimit(uaf,
    `Heap access ordering was exhausted; some accesses from ${accessBudget.firstUnassessed} through ${accesses.at(-1)?.id} were not fully assessed.`);
  if (overlap?.status === "incomplete") for (const state of states.values()) {
    markLimit(state, `Heap allocation overlap ${overlap.reason} at ${overlap.first}; ${overlap.generations.size} potentially overlapping generations were not fully assessed.`);
  }
  for (const state of states.values()) if (state.findings.length > maximumFindings) {
    const firstOmitted = state.findings[maximumFindings]!.attemptEventId;
    const lastOmitted = state.findings.at(-1)!.attemptEventId;
    state.findings.length = maximumFindings;
    markLimit(state, `The heap finding limit was reached; findings from ${firstOmitted} through ${lastOmitted} were omitted.`);
  }
  // A repeated release cannot be used as a valid-release control
  return finish({ runId: input.runId, rules: [...states.values()].map(resultFor), evaluations: evaluations.filter((item) =>
    item.rule !== "invalid-free" || !doubleAttempts.has(item.eventId)) });
}
