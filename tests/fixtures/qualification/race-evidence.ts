// Retains each assessed occurrence and the thread-only model used to order it
// The retained model is a claim that an independent verifier must reconstruct

import { analyzeNativeRaces } from "../../../src/core/race/native/analyze";
import type { NativeAccess, NativeRaceInput } from "../../../src/core/race/native/model";
import { clockPrecedes, nativeRaceOrder } from "../../../src/core/race/native/order";
import { forEachRacePair, racePairOverlap } from "../../../src/core/race/native/pairs";
import type { NativeThreadHandoff } from "../../../src/core/thread/native/handoffs";

const maximumQualificationPairs = 4096;
const maximumQualificationEvents = 32768;
const maximumRouteCharacters = 4 * 1024 * 1024;

export interface RacePairIdentity {
  readonly key: string;
  readonly languages: readonly ["c" | "rust", "c" | "rust"];
}

export interface RecordedRaceQualificationPair extends RacePairIdentity {
  readonly firstEventId: string;
  readonly secondEventId: string;
  readonly overlapStart: string;
  readonly overlapEnd: string;
  readonly ordered: boolean;
  readonly finding: boolean;
}

export interface RaceQualificationCandidates {
  readonly model: NativeRaceInput;
  readonly handoffs: readonly NativeThreadHandoff[];
  readonly evaluatedPairs: number;
  readonly analysisComplete: boolean;
  readonly pairs: readonly RecordedRaceQualificationPair[];
}

function eventPairKey(first: string, second: string): string {
  return JSON.stringify(first < second ? [first, second] : [second, first]);
}

export function raceQualificationEvidence(input: NativeRaceInput, handoffs: readonly NativeThreadHandoff[],
  identify: (first: NativeAccess, second: NativeAccess) => RacePairIdentity | null): RaceQualificationCandidates | null {
  if (input.events.length > maximumQualificationEvents || handoffs.length > 128 ||
      Object.values(input.coverage).some((complete) => !complete)) return null;
  const order = nativeRaceOrder(input);
  if (order.status !== "ready") return null;
  const analysis = analyzeNativeRaces(input);
  if (analysis.status === "invalid") return null;
  const findings = new Set(analysis.findings.map(({ firstEventId, secondEventId }) => eventPairKey(firstEventId, secondEventId)));
  const accesses = input.events.filter((event): event is NativeAccess => event.kind === "access");
  const pairs: RecordedRaceQualificationPair[] = [];
  let evaluated = 0;
  let routeCharacters = 0;
  let reachedAnalysisLimit = false;
  const complete = forEachRacePair(accesses, (left, right) => {
    // A truncated scan cannot make claims about its unevaluated suffix
    if (evaluated === analysis.evaluatedPairs) { reachedAnalysisLimit = true; return false; }
    evaluated++;
    const first = left.id < right.id ? left : right;
    const second = left.id < right.id ? right : left;
    const identity = identify(first, second);
    if (!identity) return true;
    routeCharacters += identity.key.length;
    if (routeCharacters > maximumRouteCharacters) return false;
    const range = racePairOverlap(first, second);
    const firstClock = order.clocks.get(first.id);
    const secondClock = order.clocks.get(second.id);
    if (!range || !firstClock || !secondClock) return false;
    const ordered = clockPrecedes(firstClock, secondClock) || clockPrecedes(secondClock, firstClock);
    pairs.push({ ...identity, firstEventId: first.id, secondEventId: second.id,
      overlapStart: range.start.toString(), overlapEnd: range.end.toString(), ordered,
      finding: !ordered && findings.has(eventPairKey(first.id, second.id)) });
    return pairs.length <= maximumQualificationPairs;
  });
  if ((!complete && !reachedAnalysisLimit) || evaluated !== analysis.evaluatedPairs) return null;
  pairs.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 :
    a.firstEventId < b.firstEventId ? -1 : a.firstEventId > b.firstEventId ? 1 :
      a.secondEventId < b.secondEventId ? -1 : a.secondEventId > b.secondEventId ? 1 : 0);
  return { model: input, handoffs, evaluatedPairs: evaluated,
    analysisComplete: analysis.status !== "incomplete", pairs };
}
