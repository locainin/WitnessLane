// Renders inspection details for source graph selections
// Displays functions, resources and their relationships
// Connects selected facts back to source locations

import type { BindingFact, Diagnostic, FunctionFact, Inspection, Language, ResourceFact, SourceRange, SourceRegion, SourceRelationship } from "../../core/source/protocol";
import { element, findFunction, language, relationshipLabel, type Item } from "../display";
import type { ShowSource } from "../source/context";

type Location = { range: SourceRange; language: Language };
type Link = { label: string; fact: FunctionFact };

function contexts(regions: SourceRegion[], locations: Location[]): SourceRegion[] {
  // The smallest matching region distinguishes comment candidates from surrounding source
  const matches = locations.flatMap(({ range, language: locationLanguage }) => {
    const nearest = regions.filter((region) => region.language === locationLanguage &&
      region.range.start <= range.start && region.range.end >= range.end)
      .sort((left, right) => (left.range.end - left.range.start) - (right.range.end - right.range.start))[0];
    return nearest ? [nearest] : [];
  });
  return matches.filter((region, index) => matches.findIndex((item) => item.id === region.id) === index);
}

function intersects(first: SourceRange, second: SourceRange): boolean {
  return first.start <= second.end && second.start <= first.end;
}

function diagnosticsFor(diagnostics: Diagnostic[], locations: Location[]): Diagnostic[] {
  // Range-free diagnostics apply to the whole inspection
  return diagnostics.filter((diagnostic) => !diagnostic.range || locations.some(({ range }) => intersects(diagnostic.range!, range)));
}

function addContext(detail: HTMLElement, regions: SourceRegion[], diagnostics: Diagnostic[]): void {
  for (const region of regions) {
    if (region.context === "comment" || region.context === "string") {
      detail.append(element("p", `Code detected in a ${region.context} is a ${region.status}; build participation is unconfirmed.`));
    }
  }
  for (const diagnostic of diagnostics) {
    const name = diagnostic.language === "source" ? "Source" : language(diagnostic.language);
    const message = element("p", `${name}: ${diagnostic.message}`);
    message.className = "diagnostic";
    detail.append(message);
  }
}

function frame(detail: HTMLElement, title: string, description: string): HTMLDListElement {
  const meta = element("p", description);
  meta.className = "detail-meta";
  const fields = element("dl");
  fields.className = "detail-fields";
  detail.replaceChildren(element("h2", title), meta, fields);
  return fields;
}

function field(list: HTMLDListElement, label: string, value: string): void {
  list.append(element("dt", label), element("dd", value));
}

function locationButton(label: string, range: SourceRange, showSource: ShowSource): HTMLButtonElement {
  const button = element("button", `${label} · line ${range.startLine}`);
  button.type = "button";
  button.className = "location-button";
  button.addEventListener("click", () => showSource(range));
  return button;
}

function actions(): HTMLDivElement {
  const node = element("div");
  node.className = "location-actions";
  return node;
}

function renderFunction(detail: HTMLElement, fact: FunctionFact, inspection: Inspection, showSource: ShowSource): void {
  const locations = [{ range: fact.range, language: fact.language }];
  const regions = contexts(inspection.regions, locations);
  const origin = regions[0];
  const provenance = origin?.status === "resolved" ? "Source" : origin?.status === "candidate" ? "Candidate" : "Unresolved";
  const fields = frame(detail, fact.name, `${language(fact.language)} · ${fact.kind} · ${provenance}`);
  field(fields, "Signature excerpt", fact.signature);
  if (fact.symbol) field(fields, "Symbol", fact.symbol);
  if (fact.abi) field(fields, "ABI", fact.abi);
  if (fact.callbackParameters.length) field(fields, "Callbacks", fact.callbackParameters.join(", "));
  if (fact.conditional) field(fields, "Condition", "Conditional source");
  const links = actions();
  links.append(locationButton("Show source", fact.range, showSource));
  detail.append(links);
  addContext(detail, regions, diagnosticsFor(inspection.diagnostics, locations));
}

function factLabel(fact: FunctionFact | undefined): string {
  return fact ? `${language(fact.language)} ${fact.name} (${fact.kind})` : "Unresolved";
}

function linkedFunctions(from: FunctionFact | undefined, to: FunctionFact | undefined, caller: FunctionFact | undefined): Link[] {
  const links: Link[] = [];
  if (from) links.push({ label: "Show source", fact: from });
  if (to) links.push({ label: "Show target", fact: to });
  if (caller && caller.id !== from?.id && caller.id !== to?.id) links.push({ label: "Show caller", fact: caller });
  return links;
}

function connectionActions(fact: SourceRelationship, from: FunctionFact | undefined, linked: Link[], showSource: ShowSource): HTMLDivElement {
  const node = actions();
  const callSite = ["direct-call", "callback-argument", "unresolved-indirect"].includes(fact.kind);
  const sameAsFrom = from?.range.start === fact.range.start && from.range.end === fact.range.end;
  if (callSite || !sameAsFrom) {
    node.append(locationButton(callSite ? "Show call site" : "Show connection", fact.range, showSource));
  }
  for (const link of linked) node.append(locationButton(link.label, link.fact.range, showSource));
  return node;
}

function connectionMeaning(fact: SourceRelationship): string {
  const syntax = { method: "A method expression appears at this source location.", qualified: "A qualified call appears at this source location.", macro: "A macro invocation appears at this source location." };
  if ((fact.kind === "direct-call" || fact.kind === "unresolved-indirect") && fact.callForm && fact.callForm in syntax) {
    return syntax[fact.callForm as keyof typeof syntax];
  }
  return {
    declares: "The source declares this symbol.",
    "symbol-match": "Matching symbols suggest a connection; a match alone does not show a call.",
    "direct-call": "A direct call appears at this source location.",
    "callback-argument": "A callback is passed at this call site.",
    "unresolved-indirect": "The target of this indirect call is unresolved.",
  }[fact.kind];
}

function callSyntax(fields: HTMLDListElement, fact: SourceRelationship): void {
  if (fact.callForm) field(fields, "Syntax", fact.callForm.replaceAll("-", " "));
  if (fact.resolution) field(fields, "Target resolution", fact.resolution);
  if (fact.receiver) field(fields, "Receiver", fact.receiver);
  if (fact.method) field(fields, "Method", fact.method);
  if (fact.path) field(fields, "Path", fact.path);
}

function renderConnection(
  detail: HTMLElement, fact: SourceRelationship, inspection: Inspection, byId: Map<string, FunctionFact>, showSource: ShowSource,
): void {
  const from = byId.get(fact.fromId);
  const to = findFunction(byId, fact.toId);
  const caller = findFunction(byId, fact.callerId);
  const linked = linkedFunctions(from, to, caller);
  const locations: Location[] = [
    { range: fact.range, language: caller?.language ?? fact.fromLanguage },
    ...linked.map(({ fact: target }) => ({ range: target.range, language: target.language })),
  ];
  const fields = frame(detail, fact.symbol, `${relationshipLabel(fact)} · ${fact.status}`);
  const direction = fact.kind === "declares" ? `${language(fact.fromLanguage)} declaration`
    : `${language(fact.fromLanguage)} → ${fact.toLanguage ? language(fact.toLanguage) : "unresolved"}`;
  field(fields, "Direction", direction);
  field(fields, "From", factLabel(from));
  field(fields, "To", fact.kind === "declares" ? "Declaration" : factLabel(to));
  if (caller) field(fields, "Caller", factLabel(caller));
  callSyntax(fields, fact);
  detail.append(connectionActions(fact, from, linked, showSource), element("p", connectionMeaning(fact)));
  if (fact.reason) detail.append(element("p", fact.reason));
  // The relationship reason already carries its region and build caveats
  addContext(detail, [], diagnosticsFor(inspection.diagnostics, locations));
}

function resourceDescription(item: Exclude<Item, { type: "function" | "connection" }>): string {
  return item.type === "binding" ? `Address binding · ${item.fact.status}` : `${language(item.fact.language)} · ${item.fact.kind}`;
}

function bindingCallSite(fields: HTMLDListElement, binding: BindingFact, inspection: Inspection, byId: Map<string, FunctionFact>): void {
  const call = inspection.relationships.find((item) => item.id === binding.callId);
  if (!call) return;
  const caller = byId.get(call.fromId);
  const target = findFunction(byId, call.toId);
  const from = `${language(call.fromLanguage)} ${caller?.name ?? "Unresolved"}`;
  const to = `${call.toLanguage ? language(call.toLanguage) : "Unresolved"} ${target?.name ?? call.symbol}`;
  // One pointer parameter can receive a different object at another call
  field(fields, "Call site", `${from} → ${to} · line ${call.range.startLine}`);
}

function addResourceContext(detail: HTMLElement, item: Exclude<Item, { type: "function" | "connection" }>,
  resource: ResourceFact | undefined, inspection: Inspection): void {
  if (!resource) return;
  const locations: Location[] = [{ range: item.fact.range, language: resource.language }];
  if (item.type === "binding") {
    const parameter = inspection.resources.find((entry) => entry.id === item.fact.parameterId);
    if (parameter) locations.push({ range: parameter.range, language: parameter.language });
  }
  // A compact region badge does not replace the selected item's provenance
  addContext(detail, contexts(inspection.regions, locations), diagnosticsFor(inspection.diagnostics, locations));
}

function renderResourceEvidence(
  detail: HTMLElement, item: Exclude<Item, { type: "function" | "connection" }>, inspection: Inspection,
  byId: Map<string, FunctionFact>, showSource: ShowSource,
): void {
    const fact = item.fact;
    const resource = item.type === "resource" ? item.fact : inspection.resources.find((entry) => entry.id === item.fact.resourceId);
    const title = resource?.name ?? "Source evidence";
    const fields = frame(detail, title, resourceDescription(item));
    if (resource) {
      field(fields, "Declaration", resource.declaredType);
      field(fields, "Storage", resource.storage);
    }
    if (item.type === "access") field(fields, "Caller", factLabel(byId.get(item.fact.callerId)));
    if (item.type === "binding") {
      const parameter = inspection.resources.find((entry) => entry.id === item.fact.parameterId);
      field(fields, "Parameter", parameter?.name ?? "Unknown");
      field(fields, "Argument", String(item.fact.argumentIndex + 1));
      bindingCallSite(fields, item.fact, inspection, byId);
    }
    const links = actions();
    links.append(locationButton("Show source", fact.range, showSource));
    detail.append(links);
    addResourceContext(detail, item, resource, inspection);
}

export function renderDetail(
  detail: HTMLElement, item: Item, inspection: Inspection, byId: Map<string, FunctionFact>, showSource: ShowSource,
): void {
  if (item.type === "function") renderFunction(detail, item.fact, inspection, showSource);
  else if (item.type === "connection") renderConnection(detail, item.fact, inspection, byId, showSource);
  else renderResourceEvidence(detail, item, inspection, byId, showSource);
}

export function renderEmptyDetail(detail: HTMLElement, diagnostics: Diagnostic[]): void {
  detail.replaceChildren(element("h2", "No selection"), element("p", "Select a source fact to see its details."));
  addContext(detail, [], diagnostics);
}
