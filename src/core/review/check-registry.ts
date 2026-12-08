// Defines the fixed WitnessLane checks and their evidence outcomes
// Keeps retained findings separate from coverage of other occurrences
// Shares labels and identifiers between capture and replay

import { freezeSnapshot } from "../trace/snapshot";
import type { HeapFindingReason } from "../heap/evidence";
import type { MutexJournalRef, MutexMisuseFinding } from "../mutex/native/misuse";
import type { NativeWaitCycle } from "../wait/native/analysis";

const checks = [
  { id: "heap-use-after-free", label: "Use after free", family: "heap" },
  { id: "double-free", label: "Double free", family: "heap" },
  { id: "invalid-free", label: "Invalid free", family: "heap" },
  { id: "data-race", label: "Data race", family: "memory" },
  { id: "invalid-mutex-operation", label: "Invalid mutex operation", family: "mutex" },
  { id: "mutex-deadlock", label: "Mutex deadlock", family: "mutex" },
] as const;
freezeSnapshot(checks);

type Definition = (typeof checks)[number];
export type CheckId = Definition["id"];
export type HeapCheckId = Extract<Definition, { readonly family: "heap" }>["id"];
export const heapCheckIds: readonly HeapCheckId[] = Object.freeze(checks.filter((check) => check.family === "heap").map((check) => check.id));

export function checkName(id: CheckId): string {
  return checks.find((check) => check.id === id)!.label;
}

export interface NativeFinding {
  readonly kind: "native";
  readonly origin: "native-analysis";
  readonly engine: "witnesslane";
  readonly checkId: CheckId;
  readonly id: string;
  readonly title: string;
  readonly qualification?: "process-unproved";
  readonly eventIds: readonly string[];
  readonly siteIds?: readonly string[];
  readonly reportId?: string;
  readonly cycleIndex?: number;
  readonly detail?:
    | { readonly kind: "wait-cycle"; readonly cycle: NativeWaitCycle }
    | { readonly kind: "allocation"; readonly generation: string | null; readonly address: string;
        readonly allocationEventId: string | null; readonly releaseEventId: string | null; readonly attemptEventId: string;
        readonly reasons: readonly HeapFindingReason[] }
    | { readonly kind: "mutex"; readonly instance: string; readonly mode: string; readonly address: string;
        readonly tid: string; readonly operationSite: string; readonly creationSite: string; readonly statusCode: string;
        readonly sequence?: string; readonly subtype?: MutexMisuseFinding["subtype"];
        readonly owner?: MutexJournalRef; readonly ownerRelease?: MutexJournalRef };
}

export interface ExcludedAccessSite { readonly siteId: string | null; readonly count: number }

interface Evaluation {
  readonly excludedAccessSites?: readonly ExcludedAccessSite[];
  readonly evaluatedOccurrences: number;
  readonly occurrenceKind?: "ordered-address-pairs" | "sampled-mutex-wait-edges";
  readonly reason: string | null;
  readonly sourceSiteIds?: readonly string[];
}

type Outcome = Evaluation & (
  | { readonly status: "finding"; readonly findings: readonly [NativeFinding, ...NativeFinding[]] }
  | { readonly status: "no-counterexample"; readonly findings: readonly []; readonly reason: null }
  | { readonly status: "incomplete" | "unsupported" | "not-run"; readonly findings: readonly []; readonly reason: string }
);

export type BuiltinCheckResult = Definition & Outcome;

export function finding(checkId: CheckId, id: string, title: string, eventIds: readonly string[],
  refs?: Pick<NativeFinding, "siteIds" | "reportId" | "cycleIndex" | "detail">): NativeFinding {
  return { kind: "native", origin: "native-analysis", engine: "witnesslane", checkId, id, title, eventIds, ...refs };
}

export function checkOutcome(findings: readonly NativeFinding[], evaluatedOccurrences: number,
  reason: string | null): Outcome {
  const [first, ...rest] = findings;
  if (first) return { status: "finding", findings: [first, ...rest], evaluatedOccurrences, reason };
  if (reason !== null) return unavailable("incomplete", reason, evaluatedOccurrences);
  if (evaluatedOccurrences === 0) return unavailable("not-run", "No qualifying operation was observed.");
  return { status: "no-counterexample", findings: [], evaluatedOccurrences, reason: null };
}

export function unavailable(status: "incomplete" | "unsupported" | "not-run", reason: string,
  evaluatedOccurrences = 0): Outcome {
  return { status, findings: [], evaluatedOccurrences, reason };
}

export function systemChecks(evaluations: Partial<Record<CheckId, Outcome>>): readonly BuiltinCheckResult[] {
  const results = checks.map((check) => ({ ...check,
    ...(evaluations[check.id] ?? unavailable("unsupported", "This recording has no qualified evidence channel for this check.")) }));
  freezeSnapshot(results);
  return results;
}
