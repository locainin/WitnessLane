// Renders the selected recorded event and source context
// Shows observed values, checks and available lock context
// Keeps pointer bindings separate from observed objects

import type { ReplayState } from "../../core/replay";
import { memoryObservation } from "../../core/replay/evidence-query";
import { accessLockContexts } from "../../core/evidence/native-access-context";
import type { TraceBundle, TraceEvent } from "../../core/trace";
import type { NativeRecordingBundle } from "../../core/recording/native";
import { traceIndex, type TraceIndex } from "../../core/trace/indexing";
import { boundedText, element, formatHexAddress, language, threadNativeIdMap } from "../display";
import { action, eventName } from "../event-display";
import { isPredicateCheck, predicateValue, renderCheckHistory } from "../history/check";
import { recordedCallContext } from "./call-context";
import { threadToken } from "../visual-encoding";
import type { ReplaySourceInspector } from "../replay/source-inspector";
import { copyControl } from "../source/copy";

type Site = TraceBundle["siteMap"][number];

function field(list: HTMLDListElement, name: string, value: string, copy = false): void {
  const displayed = boundedText(value, 512);
  const item = element("dd");
  const text = element("span", displayed);
  item.append(text);
  // Offer copying only when the displayed value is the complete value
  if (copy && displayed === value) item.append(copyControl(name[0]!.toLowerCase() + name.slice(1), () => value, text).host);
  list.append(element("dt", name), item);
}

function observedResource(fields: HTMLDListElement, index: TraceIndex, event: TraceEvent): void {
  const instance = index.instancesById.get(event.resourceInstanceId ?? "");
  if (!instance) return;
  const resource = index.resourcesById.get(instance.resourceId)!;
  field(fields, "Observed object claim", resource.name || resource.id);
  field(fields, "Object ID", instance.id, true);
  if (instance.address) field(fields, "Object address", formatHexAddress(instance.address), true);
}

function addResources(fields: HTMLDListElement, index: TraceIndex, event: TraceEvent, site: Site | undefined): void {
  const declared = index.resourcesById.get(site?.resourceId ?? "");
  if (declared) {
    field(fields, "Source resource", declared.name || declared.id);
    if (declared.id !== declared.name) field(fields, "Resource ID", declared.id, true);
  }
  observedResource(fields, index, event);
}

function observationText(index: TraceIndex, threads: ReadonlyMap<string, string>, event: TraceEvent): string {
  const site = index.sitesById.get(event.siteId ?? "");
  const thread = threads.get(event.threadId) ?? event.threadId;
  return `${threadToken(index.trace, event.threadId).label} · Thread ${boundedText(thread, 25)}: ${boundedText(site?.label ?? eventName(event), 64)} ${event.value ?? "unknown"}`;
}

function addObservations(detail: HTMLElement, state: ReplayState, event: TraceEvent, select: (event: TraceEvent) => void): void {
  if (!event.resourceInstanceId) return;
  const index = traceIndex(state.trace);
  const threads = threadNativeIdMap(state.trace);
  const shown: TraceEvent[] = [];
  let total = 0;
  for (let i = state.observations.length - 1; i >= 0; i--) {
    const item = state.observations[i]!;
    if (item.resourceInstanceId !== event.resourceInstanceId) continue;
    total++;
    if (shown.length < 50) shown.push(item);
  }
  if (!total) return;
  shown.reverse();
  const title = total > shown.length ? `Observations · last ${shown.length} of ${total}` : "Observations";
  const list = element("ul"); list.className = "observation-list";
  for (const item of shown) {
    const entry = element("li");
    entry.append(action(observationText(index, threads, item), () => select(item)));
    list.append(entry);
  }
  detail.append(element("h3", title), list, element("p", "Recorded observations do not establish a global memory order."));
}

function addHeapFields(fields: HTMLDListElement, heap: NonNullable<TraceEvent["heap"]>): void {
  if ("attemptId" in heap) {
    field(fields, "Completed release attempt", heap.attemptId, true);
    if (heap.released !== undefined) field(fields, "Released", heap.released ? "Yes" : "No");
    return;
  }
  field(fields, "Allocation generation", heap.allocationId ?? "Unresolved", heap.allocationId !== null);
  field(fields, "Heap address", formatHexAddress(heap.address), true);
  if ("allocator" in heap) field(fields, "Allocator model", heap.allocator ?? "Unresolved");
  if ("layout" in heap && heap.layout) field(fields, "Layout", `${heap.layout.size} bytes · align ${heap.layout.alignment}`);
  if ("provenance" in heap && heap.provenance) field(fields, "Pointer provenance", heap.provenance);
  if ("reason" in heap && heap.reason) field(fields, "Unqualified reason", heap.reason);
  if ("size" in heap) field(fields, "Allocation size", `${heap.size} bytes`);
  if ("widthBytes" in heap) {
    // The probe retains the attempt even if execution stops at the operation
    field(fields, "Access attempt", `${heap.mode} · Before memory operation`);
    field(fields, "Access width", `${heap.widthBytes} ${heap.widthBytes === 1 ? "byte" : "bytes"}`);
    field(fields, "Atomicity", heap.atomicity);
  }
}

function addProvenanceFields(fields: HTMLDListElement, item: NonNullable<TraceEvent["provenance"]>): void {
  field(fields, "Evidence", "Diagnostic only · not a qualified finding");
  const reference = (value: { thread: string; sequence: string }) => `thread ${value.thread} · sequence ${value.sequence}`;
  const address = (value: string) => formatHexAddress(value);
  const range = (value: { thread: string; sequence: string; address: string; offset: string; size: string }) =>
    `${reference(value)} · address ${address(value.address)} · offset ${value.offset} · ${value.size} bytes`;
  switch (item.phase) {
    case "storage-begin":
      field(fields, "Storage base", address(item.address), true);
      field(fields, "Storage size", `${item.size} bytes`);
      break;
    case "storage-end": field(fields, "Storage identity", reference(item.storage)); break;
    case "attempt": {
      field(fields, "Operation", item.operation);
      field(fields, "Storage range", range(item.storage));
      if (item.source) field(fields, "Source range", range(item.source));
      const origin = item.origin;
      field(fields, "Pointer origin", origin.kind === "unknown" ? "Unknown" : origin.kind === "null" ? "Null" :
        `${origin.kind === "allocation" ? `${origin.domain} allocation` : "Load"} · ${reference(origin)} · offset ${origin.offset}`);
      field(fields, "Atomicity", item.atomicity);
      break;
    }
    case "effect":
      field(fields, "Attempt sequence", item.attemptSequence);
      field(fields, "Pointer bits", item.bits === undefined ? "Not recorded" : address(item.bits), item.bits !== undefined);
      break;
    case "completion": field(fields, "Attempt sequence", item.attemptSequence); break;
    case "error":
      field(fields, "Attempt sequence", item.attemptSequence);
      field(fields, "Error code", item.code);
      break;
  }
}

function addValues(fields: HTMLDListElement, event: TraceEvent, predicate: boolean, compilerSite: boolean,
  evidenceQualified: boolean): void {
  if (event.provenance) addProvenanceFields(fields, event.provenance);
  if (!evidenceQualified) {
    // Raw values remain inspectable without turning them into a verdict
    if (event.value !== null) field(fields, "Retained value", `${event.value} · unverified`);
    if (event.expected !== null) field(fields, "Retained expected value", `${event.expected} · unverified`);
    if (event.kind === "check") field(fields, "Check result", event.passed === false
      ? "Recorded failure · process-unproved" : "unverified · process coverage is unproved");
    return;
  }
  if (event.heap) addHeapFields(fields, event.heap);
  if (event.indirectCall) {
    field(fields, "Target address bits", formatHexAddress(event.indirectCall.target), true);
    field(fields, "Target identity", "Module identity and target execution unknown");
  }
  const memory = memoryObservation(event);
  const compilerBits = compilerSite && !!event.memory;
  if (memory?.kind === "pointer") {
    field(fields, "Observed pointer", memory.address === "0x0" ? "Null" : memory.address ?? "Unknown", !!memory.address && memory.address !== "0x0");
    if (memory.address !== "0x0" && memory.instanceId === null) field(fields, "Target", "Unresolved object lifetime");
  } else if (event.value !== null) field(fields, predicate ? "Predicate result" : event.kind === "check" ? "Actual" : compilerBits ? "Observed bits (unsigned)" : "Observed value",
    predicate ? predicateValue(event.value) : event.value);
  if (event.atomic) {
    field(fields, "Comparison expected", event.atomic.expectedBefore);
    field(fields, "Desired bits", event.atomic.desired);
    field(fields, "Operation result", event.atomic.success ? "Succeeded · desired value written" : "Failed · no value written");
    field(fields, "Success order", event.atomic.successOrder);
    field(fields, "Failure order", event.atomic.failureOrder);
    field(fields, "Compare-exchange", event.atomic.weak ? "Weak" : "Strong");
  }
  if (event.rmw) {
    field(fields, "Atomic operation", event.rmw.operation);
    field(fields, "Operand bits", event.rmw.operand);
    field(fields, "Result bits", event.rmw.result);
  }
  if (event.comparison) {
    const comparison = event.comparison;
    const operand = (value: string): string => comparison.predicate.startsWith("s")
      ? `${value} · signed ${BigInt.asIntN(comparison.widthBytes * 8, BigInt(value))}` : value;
    field(fields, "Predicate", event.comparison.predicate);
    field(fields, "Left operand", operand(event.comparison.left));
    field(fields, "Right operand", operand(event.comparison.right));
    field(fields, "Operand width", `${event.comparison.widthBytes} ${event.comparison.widthBytes === 1 ? "byte" : "bytes"}`);
    field(fields, "Result", event.comparison.result ? "True" : "False");
  }
  if (event.barrier) {
    field(fields, "Barrier address", formatHexAddress(event.barrier.address), true);
    if (event.barrier.participants !== null) field(fields, "Participants", event.barrier.participants);
    if (event.barrier.status !== null) field(fields, "Barrier return code", event.barrier.status);
    field(fields, "Barrier identity", "Lifetime and generation unresolved");
  }
  if (compilerBits && event.value !== null) field(fields, "Value encoding", "Unsigned decimal bit pattern; source signedness is not recorded.");
  const access = event.memory;
  if (access && memory && memory.kind !== "pointer" && memory.span) {
    field(fields, "Observed byte range", `${memory.span.start} to ${memory.span.endExclusive} (exclusive)`);
    field(fields, "Access width", `${access.widthBytes} ${access.widthBytes === 1 ? "byte" : "bytes"}`);
    field(fields, "Atomicity", access.atomicity ?? "unknown");
    if (access.order) field(fields, "Memory order", access.order);
  }
  if (event.expected !== null) field(fields, predicate ? "Expected predicate" : "Expected", predicate ? predicateValue(event.expected) : event.expected);
  if (event.passed !== null) field(fields, "Check", event.passed ? "Passed" : "Failed");
  if (event.status) field(fields, "Status", event.status);
}

function addLockContext(detail: HTMLElement, state: ReplayState, event: TraceEvent,
  sources: ReplaySourceInspector, evidence: NativeRecordingBundle | undefined): void {
  if (!event.memory) return;
  if (!state.evidenceQualified) {
    detail.append(element("p", "Lock context is unavailable because process coverage is unproved."));
    return;
  }
  const context = accessLockContexts(state.trace, evidence?.rawChannels, evidence)?.get(event.id);
  const section = element("section");
  section.setAttribute("aria-label", "Observed lock context");
  section.append(element("h3", "Observed lock context"));
  if (!context) {
    section.append(element("p", "Lock context is unavailable for this access."));
  } else if (!context.length) {
    section.append(element("p", "No supported locks observed as held at this access."));
  } else {
    for (const lock of context) {
      const row = element("p", `Lock ${lock.lockId} · ${lock.mode} · address ${lock.address} · ${lock.size} bytes`);
      section.append(row);
      const site = traceIndex(state.trace).sitesById.get(lock.acquisitionSite);
      if (site) {
        const mapping = site.original ?? site;
        section.append(action(`Show lock acquisition · line ${mapping.range.startLine}`, () => {
          if (!sources.owns(state.trace.bundle)) return;
          const choices = sources.show(site, state.trace.bundle).filter((item): item is HTMLButtonElement => item instanceof HTMLButtonElement);
          choices.at(-1)?.click();
        }));
      }
    }
  }
  section.append(element("p", "Recorded same-thread observations. Other synchronization may be unobserved."));
  detail.append(section);
}

function failedCheckComparison(event: TraceEvent, predicate: boolean): HTMLElement | undefined {
  if (event.kind !== "check" || event.passed !== false || event.value === null || event.expected === null) return;
  if (predicate) {
    const figure = element("figure"); figure.className = "check-comparison";
    figure.setAttribute("aria-label", "Failed predicate");
    figure.append(element("figcaption", "Recorded predicate result · Failed"),
      element("p", `Observed ${predicateValue(event.value)} · expected ${predicateValue(event.expected)}`));
    return figure;
  }
  const actual = BigInt(event.value);
  const expected = BigInt(event.expected);
  const actualMagnitude = actual < 0n ? -actual : actual;
  const expectedMagnitude = expected < 0n ? -expected : expected;
  // Validated failed equality checks differ, so at least one magnitude is nonzero
  const scale = actualMagnitude > expectedMagnitude ? actualMagnitude : expectedMagnitude;
  const figure = element("figure"); figure.className = "check-comparison";
  figure.setAttribute("aria-label", "Failed check value comparison");
  const list = element("ul"); list.className = "check-values";
  for (const item of [
    { name: "Actual", label: "Actual", value: event.value, number: actual },
    { name: "Expected", label: "Expected", value: event.expected, number: expected },
  ]) {
    const row = element("li"); row.className = `check-value-${item.name.toLowerCase()}`;
    const label = element("div"); label.className = "check-value-label";
    label.append(element("span", `${item.label} `), element("strong", item.value));
    // Exact values remain available when the decorative track is hidden
    const track = element("div"); track.className = "check-track"; track.setAttribute("aria-hidden", "true");
    const marker = element("span"); marker.className = "check-marker";
    // Scale exact integers before converting the position to a percentage
    const position = scale === 0n ? 50 : Number(5000n + item.number * 5000n / scale) / 100;
    marker.style.setProperty("--check-position", `${position}%`);
    track.append(marker); row.append(label, track); list.append(row);
  }
  const axis = element("div", "negative ← 0 → positive"); axis.className = "check-axis"; axis.setAttribute("aria-hidden", "true");
  figure.append(element("figcaption", "Recorded equality check · Failed"), list, axis,
    element("p", "Positions use a shared scale centered on zero and are approximate; values are exact. A failed check alone does not establish a cause."));
  return figure;
}

function addCallContext(fields: HTMLDListElement, state: ReplayState, event: TraceEvent): void {
  const context = recordedCallContext(state, event);
  if (!context) {
    if (event.scopeContext) field(fields, "Call context", "Unknown after missing scope evidence");
    return;
  }
  field(fields, "Call instance", context.id, true);
  if (context.executing) field(fields, "Executing callable", `${language(context.executing.language)} ${context.executing.name}`);
  const parent = context.parent ? `${language(context.parent.language)} ${context.parent.name}`
    : context.parentUnknown ? "Unknown in this prefix" : "No parent recorded";
  field(fields, "Recorded parent operation", parent);
}

export function renderRecordedDetail(detail: HTMLElement, state: ReplayState, event: TraceEvent | undefined, sources: ReplaySourceInspector,
  select: (event: TraceEvent) => void, evidence?: NativeRecordingBundle, compilerSite = false): void {
  if (!event) {
    detail.replaceChildren(element("h2", "No event selected"), element("p", "Use Next to move through the recording."));
    sources.clear();
    return;
  }
  const trace = state.trace.bundle;
  const index = traceIndex(state.trace);
  const site = index.sitesById.get(event.siteId ?? "");
  const thread = trace.threads.find((item) => item.id === event.threadId);
  const meta = element("p", `Thread ${boundedText(thread?.nativeId ?? event.threadId, 25)} · ${threadToken(state.trace, event.threadId).label} · sequence ${event.sequence}`);
  meta.className = "detail-meta";
  const fields = element("dl"); fields.className = "detail-fields";
  if (site) field(fields, "Site", site.label);
  field(fields, "Event ID", event.id, true);
  if (site) {
    field(fields, "Site ID", site.id, true);
    field(fields, "Source ID", site.sourceId, true);
  }
  if (state.evidenceQualified) {
    addCallContext(fields, state, event);
    addResources(fields, index, event, site);
  } else {
    const instance = index.instancesById.get(event.resourceInstanceId ?? "");
    if (instance) {
      // Keep retained object claims visibly separate from qualified evidence
      field(fields, "Object evidence", "Retained object claim · unverified");
      field(fields, "Retained object ID", instance.id, true);
      if (instance.address) field(fields, "Retained object address", formatHexAddress(instance.address), true);
    }
  }
  const predicate = event.kind === "check" && isPredicateCheck(trace, site);
  addValues(fields, event, predicate, compilerSite, state.evidenceQualified);
  const comparison = state.evidenceQualified ? failedCheckComparison(event, predicate) : undefined;
  detail.replaceChildren(element("h2", eventName(event)), meta);
  if (event.kind === "check" && state.evidenceQualified) detail.append(renderCheckHistory(state, event, select));
  if (comparison) detail.append(comparison);
  detail.append(fields);
  if (state.evidenceQualified) addObservations(detail, state, event, select);
  if (site) {
    // A gapped or unentered scope cannot supply original function context
    const active = compilerSite && !site.original && state.threads.find((item) => item.id === event.threadId)?.context.at(-1);
    const entry = active && active === event.callId ? index.invocationsByCall.get(active) : undefined;
    const originalFunction = entry?.siteId ? index.sitesById.get(entry.siteId)?.original ?? null : null;
    detail.append(...sources.show(site, trace, compilerSite ? { originalFunction } : undefined));
  } else sources.clear();
  addLockContext(detail, state, event, sources, evidence);
}
