// Builds the lookup tables used during trace validation
// Rejects duplicate identities before they can resolve ambiguously

import { indexById } from "./snapshot";
import type { TraceBundle, TraceEvent } from "../trace";
import { TraceError } from "./primitives";

type Source = TraceBundle["sources"][number];
type Site = TraceBundle["siteMap"][number];
type Call = TraceBundle["calls"][number];
export interface Indexes {
  sources: Map<string, Source>;
  sites: Map<string, Site>;
  callables: Map<string, TraceBundle["callables"][number]>;
  resources: Map<string, TraceBundle["resources"][number]>;
  threads: Map<string, TraceBundle["threads"][number]>;
  instances: Map<string, TraceBundle["resourceInstances"][number]>;
  calls: Map<string, Call>;
  events: Map<string, TraceEvent>;
}

export function reject(message: string): never { throw new TraceError(message); }

export function indexesFor(bundle: TraceBundle): Indexes {
  // Duplicate identities must fail before any snapshot or reference checks
  return {
    sources: indexById(bundle.sources, "source", reject),
    sites: indexById(bundle.siteMap, "site", reject),
    callables: indexById(bundle.callables, "callable", reject),
    resources: indexById(bundle.resources, "resource", reject),
    threads: indexById(bundle.threads, "thread", reject),
    instances: indexById(bundle.resourceInstances, "resource instance", reject),
    calls: indexById(bundle.calls, "call", reject),
    events: indexById(bundle.events, "event", reject),
  };
}
