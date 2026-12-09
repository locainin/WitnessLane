// Typed omissions and three-valued reachability for happens-before queries
// Prevents silent conflation of budget exhaustion or skipped edges with "unordered"

export type OrderingOmission =
  | { readonly kind: "cycle"; readonly droppedEdgeKinds: readonly string[] }
  | { readonly kind: "thread-cap"; readonly observed: number; readonly limit: number; readonly subsystem: string }
  | { readonly kind: "atomic-inference-unavailable"; readonly reason: string }
  | { readonly kind: "budget-exhausted"; readonly budget: number; readonly subsystem: string }
  | { readonly kind: "mutex-partial"; readonly reason: string }
  | { readonly kind: "barrier-incomplete"; readonly reason: string };

export type Reach<TPath> =
  | { readonly kind: "ordered"; readonly path: TPath }
  | { readonly kind: "unordered" }
  | { readonly kind: "unknown"; readonly omission: OrderingOmission };
