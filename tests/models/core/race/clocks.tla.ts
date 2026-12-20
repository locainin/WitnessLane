// Two events per thread with any subset of the eight directed cross-thread edges
import { addEdge, computeClocks } from "../../../../src/core/race/recorded/runtime/clock-graph";
import { clockPrecedes } from "../../../../src/core/race/native/coherence";

let links = 0;

export function connect(bit: 1 | 2 | 4 | 8 | 16 | 32 | 64 | 128) {
  links |= bit;
}

export function agreesWithPaths() {
  const ids = ["a1", "a2", "b1", "b2"];
  const nodes = new Map(ids.map(id => [id, { thread: id[0]! }]));
  const edges = new Map<string, Set<string>>();
  const paths = ids.map(() => new Set<string>());
  // The reference graph starts with strict program order, without reflexive edges
  let bit = 1;
  for (const [i, from] of ids.entries()) {
    for (const [j, to] of ids.entries()) {
      const local = from[0] === to[0];
      if (local ? i < j : (links & bit) !== 0) {
        paths[i]!.add(to);
        addEdge(edges, from, to);
      }
      if (!local) bit *= 2;
    }
  }
  // Transitive closure gives a clock-independent answer even for cyclic evidence
  for (const [k, via] of ids.entries()) {
    for (const path of paths) if (path.has(via)) for (const end of paths[k]!) path.add(end);
  }
  const clocks = computeClocks(nodes, new Map([["a", 0], ["b", 1]]), edges);
  if (ids.some((id, index) => paths[index]!.has(id))) return clocks === null;
  if (!clocks) return false;
  for (const [i, from] of ids.entries()) {
    for (const to of ids) {
      if (from !== to && clockPrecedes(clocks.get(from)!, clocks.get(to)!) !== paths[i]!.has(to)) return false;
    }
  }
  return true;
}
