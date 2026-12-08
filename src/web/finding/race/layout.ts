// Places qualified order nodes in ranks without adding ordering claims
// Keeps branches near their predecessors to reduce crossed edges

interface Edge { readonly from: number; readonly to: number }
interface Point { readonly x: number; readonly y: number }

export function raceOrderLayout(count: number, edges: readonly Edge[]): { width: number; height: number; positions: Point[] } {
  const ranks = Array<number>(count).fill(0);
  // The longest predecessor path sets each node's column
  for (let pass = 0; pass < count; pass++) {
    for (const edge of edges) ranks[edge.to] = Math.max(ranks[edge.to]!, ranks[edge.from]! + 1);
  }
  const columns = Math.max(...ranks) + 1;
  const height = 180;
  const positions: Point[] = Array(count);
  for (let rank = 0; rank < columns; rank++) {
    const peers = ranks.flatMap((item, index) => item === rank ? [index] : []);
    const predecessorRow = (index: number): number => {
      const parents = edges.filter((edge) => edge.to === index).map((edge) => positions[edge.from]!.y);
      return parents.length ? parents.reduce((sum, y) => sum + y, 0) / parents.length : height / 2;
    };
    peers.sort((first, second) => predecessorRow(first) - predecessorRow(second));
    for (const [row, index] of peers.entries()) {
      positions[index] = { x: rank * 180 + 90, y: (row + 1) * height / (peers.length + 1) };
    }
  }
  return { width: Math.max(180, columns * 180), height, positions };
}
