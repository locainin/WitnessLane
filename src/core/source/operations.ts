// Finds source resource bindings and access operations
// Connects address arguments to supported resource facts
// Keeps the number of inferred bindings bounded

import type { BindingFact, ResourceFact, SourceRelationship } from "./protocol";

export const MAX_BINDINGS = 512;
export type AddressSite = { argumentStart: number; resourceId: string };
type Lookup = {
  addresses: Map<number, string | null>;
  resources: Map<string, ResourceFact>;
  formals: Map<string, ResourceFact | null>;
};
type BindableCall = SourceRelationship & { callerId: string; toId: string; arguments: NonNullable<SourceRelationship["arguments"]> };

function addressIndex(addresses: AddressSite[]): Lookup["addresses"] {
  const result: Lookup["addresses"] = new Map();
  for (const { argumentStart, resourceId } of addresses) {
    const previous = result.get(argumentStart);
    result.set(argumentStart, previous === undefined || previous === resourceId ? resourceId : null);
  }
  return result;
}

function formalIndex(resources: ResourceFact[]): Lookup["formals"] {
  const result: Lookup["formals"] = new Map();
  for (const resource of resources) {
    if (!resource.ownerId || resource.kind !== "pointer-parameter") continue;
    const key = `${resource.ownerId}:${resource.name}`;
    result.set(key, result.has(key) ? null : resource);
  }
  return result;
}

function bindingStatus(call: SourceRelationship, actual: ResourceFact, formal: ResourceFact): BindingFact["status"] {
  return call.status === "candidate" || actual.conditional || formal.conditional ? "candidate" : "source";
}

function bindableCall(call: SourceRelationship): call is BindableCall {
  return !!call.callerId && !!call.toId && !!call.arguments && call.status !== "unresolved";
}

function argumentBinding(call: BindableCall, index: number, name: string | null | undefined, lookup: Lookup): BindingFact | null {
  const argument = call.arguments[index]!;
  if (!name || argument.kind !== "address") return null;
  const actualId = lookup.addresses.get(argument.range.start);
  const actual = actualId ? lookup.resources.get(actualId) : null;
  const formal = lookup.formals.get(`${call.toId}:${name}`);
  // Ambiguous or unsupported address expressions do not create a link
  if (!actual || actual.language !== call.fromLanguage || !formal) return null;
  return { id: `binding:${call.id}:${index}`, callId: call.id, argumentIndex: index,
    resourceId: actual.id, parameterId: formal.id, range: argument.range, status: bindingStatus(call, actual, formal) };
}

// A binding belongs to one call site and does not unify the parameter globally
export function findBindings(relationships: SourceRelationship[], resources: ResourceFact[],
  parameters: Record<string, (string | null)[]>, addresses: AddressSite[]): { bindings: BindingFact[]; truncated: boolean } {
  const bindings: BindingFact[] = [];
  const lookup: Lookup = { addresses: addressIndex(addresses), resources: new Map(resources.map((item) => [item.id, item])),
    formals: formalIndex(resources) };
  for (const call of relationships) {
    if (!bindableCall(call)) continue;
    const names = parameters[call.toId] ?? [];
    for (let index = 0; index < call.arguments.length; index++) {
      const binding = argumentBinding(call, index, names[index], lookup);
      if (!binding) continue;
      if (bindings.length === MAX_BINDINGS) return { bindings, truncated: true };
      bindings.push(binding);
    }
  }
  return { bindings, truncated: false };
}
