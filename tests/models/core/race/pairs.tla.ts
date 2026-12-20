// Check which pairs of two-byte accesses qualify before happens-before analysis
import type { NativeAccess } from "../../../../src/core/race/native/model";
import { racePairOverlap } from "../../../../src/core/race/native/pairs";

let offset = 0;
let sameThread = false;
let storage: string | null = "original";
let bothRead = false;
let firstAtomic = false;
let secondAtomic = false;

// Include adjacent ranges, one-byte overlaps and exact aliasing
export function move(next: -2 | -1 | 0 | 1 | 2) { offset = next; }
export function useSameThread() { sameThread = true; }
export function recycleAddress() { storage = "replacement"; }
export function loseIdentity() { storage = null; }
export function readOnly() { bothRead = true; }
export function makeFirstAtomic() { firstAtomic = true; }
export function makeSecondAtomic() { secondAtomic = true; }

export function correctOverlap() {
  const first: NativeAccess = {
    kind: "access", id: "a", site: "A", sequence: "1", thread: "t1", storage: "original",
    address: "100", width: 2, mode: bothRead ? "read" : "write", readFrom: null,
    atomicity: firstAtomic ? "atomic" : "non-atomic", order: firstAtomic ? "relaxed" : null,
  };
  const second: NativeAccess = {
    ...first, id: "b", site: "B", sequence: sameThread ? "2" : "1", thread: sameThread ? "t1" : "t2", storage,
    address: String(100 + offset), mode: "read",
    atomicity: secondAtomic ? "atomic" : "non-atomic", order: secondAtomic ? "relaxed" : null,
  };
  const forward = racePairOverlap(first, second);
  const reverse = racePairOverlap(second, first);
  if (sameThread || storage !== "original" || bothRead || (firstAtomic && secondAtomic) || offset === -2 || offset === 2) {
    return forward === null && reverse === null;
  }
  // Only bytes 100 and 101 can be shared, with an exclusive upper bound
  return forward !== null && reverse !== null &&
    forward.start === (offset === 1 ? 101n : 100n) && forward.end === (offset === -1 ? 101n : 102n) &&
    reverse.start === forward.start && reverse.end === forward.end;
}
