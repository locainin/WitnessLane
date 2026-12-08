// Analyzes qualified native accesses using a reference vector-clock model
// Reports conflicting byte overlaps only under complete synchronization coverage
// Keeps unsupported evidence and exhausted work distinct from a clear result

import { nativeRaceInputSchema, type NativeAccess, type NativeRaceFinding, type NativeRaceResult } from "./model";
import { clockPrecedes, nativeRaceOrder } from "./order";
import { forEachRacePair, racePairOverlap } from "./pairs";
import { freezeSnapshot } from "../../trace/snapshot";
import { MAX_TRACE_EVENTS } from "../../recording/input";

const maxFindings = 1024;

export function analyzeNativeRaces(value: unknown): NativeRaceResult {
  const finish = (result: NativeRaceResult): NativeRaceResult => { freezeSnapshot(result); return result; };
  if (value !== null && typeof value === "object" && "events" in value && Array.isArray(value.events) &&
    value.events.length > MAX_TRACE_EVENTS) return finish({ status: "incomplete", findings: [], evaluatedPairs: 0, reason: "The event count exceeds the recording limit." });
  const parsed = nativeRaceInputSchema.safeParse(value);
  if (!parsed.success) return finish({ status: "invalid", findings: [], evaluatedPairs: 0, reason: "The qualified event history is invalid." });
  const input = parsed.data;
  if (Object.values(input.coverage).some((complete) => !complete)) {
    return finish({ status: "incomplete", findings: [], evaluatedPairs: 0, reason: "Required memory, synchronization, lifetime, or atomic coverage is unavailable." });
  }
  const order = nativeRaceOrder(input);
  if (order.status !== "ready") return finish({ ...order, findings: [], evaluatedPairs: 0 });
  const accesses = input.events.filter((event): event is NativeAccess => event.kind === "access");
  const findings: NativeRaceFinding[] = [];
  let evaluatedPairs = 0;
  const completed = forEachRacePair(accesses, (left, right) => {
    const first = left.id < right.id ? left : right;
    const second = left.id < right.id ? right : left;
    const range = racePairOverlap(first, second);
    if (!range || clockPrecedes(order.clocks.get(first.id)!, order.clocks.get(second.id)!) ||
      clockPrecedes(order.clocks.get(second.id)!, order.clocks.get(first.id)!)) { evaluatedPairs++; return true; }
    if (findings.length === maxFindings) return false;
    evaluatedPairs++;
    findings.push({ engine: "witnesslane-native-reference", runId: input.runId, processInstance: input.processInstance,
      firstEventId: first.id, secondEventId: second.id, storage: first.storage!, overlapStart: range.start.toString(),
      overlapEnd: range.end.toString(), firstSite: first.site, secondSite: second.site });
    return true;
  });
  findings.sort((first, second) => first.firstEventId < second.firstEventId ? -1 : first.firstEventId > second.firstEventId ? 1 :
    first.secondEventId < second.secondEventId ? -1 : first.secondEventId > second.secondEventId ? 1 : 0);
  if (!completed) return finish({ status: "incomplete", findings, evaluatedPairs, reason: "The bounded pair analysis was exhausted." });
  return findings.length ? finish({ status: "findings", findings, evaluatedPairs, reason: null })
    : finish({ status: "no-witness", findings: [], evaluatedPairs, reason: null });
}
