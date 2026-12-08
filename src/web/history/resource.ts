// Displays access history for the pinned replay subject
// Shows observations through the current cursor
// Connects history navigation to the shared event state

import { focusHistory, matchesFocus, nextAccess, nextInvocation, previousAccess, type Focus } from "../../core/replay/focus";
import type { ReplayState } from "../../core/replay";
import type { TraceEvent } from "../../core/trace";
import type { TraceIndex } from "../../core/trace/indexing";
import { boundedText, element, formatHexAddress } from "../display";
import { action, eventName } from "../event-display";
import { threadToken } from "../visual-encoding";
import { atomicRmwLabel, compareExchangeLabel } from "../atomic-display";

interface HistoryActions {
  currentCursor: () => number;
  move: (cursor: number) => void;
  select: (event: TraceEvent) => void;
  unpin: () => void;
}

type ResourceFocus = Extract<Focus, { kind: "resource" | "instance" }>;
type CallFocus = Extract<Focus, { kind: "callable" | "call" }>;
type Site = NonNullable<ReturnType<TraceIndex["sitesById"]["get"]>>;

function callSubject(index: TraceIndex, focus: CallFocus): string {
  const call = focus.kind === "call" ? index.callsById.get(focus.callId) : undefined;
  const callable = index.callablesById.get(focus.kind === "callable" ? focus.callableId : call!.callableId)!;
  const selection = focus.kind === "call" ? `Call instance ${focus.callId} and recorded descendants`
    : focus.callId ? `Invocation ${focus.callId}` : "All invocations";
  return `${boundedText(callable.name || callable.id, 80)} · ${boundedText(selection, 160)}`;
}

function resourceSubject(index: TraceIndex, focus: ResourceFocus): string {
  const resourceId = focus.kind === "resource" ? focus.resourceId : index.instancesById.get(focus.instanceId)!.resourceId;
  const resource = index.resourcesById.get(resourceId)!;
  const location = `${resource.sourceId}:${resource.range.startLine}`;
  return `${boundedText(resource.name || resource.id, 80)} · ${boundedText(focus.instanceId ?? "No instance recorded", 120)} · ${boundedText(location, 100)}`;
}

function valueText(event: TraceEvent, qualified: boolean): string {
  if (!qualified) return `retained value ${event.value ?? "unknown"} · unverified`;
  if (event.atomic) return compareExchangeLabel(event);
  if (event.rmw) return atomicRmwLabel(event);
  if (event.kind === "check") return `actual ${event.value ?? "unknown"}, expected ${event.expected ?? "unknown"} · ${event.passed === null ? "unknown" : event.passed ? "passed" : "failed"}`;
  if (event.kind === "pointervalue") return `pointer ${event.value === null ? "unknown" : formatHexAddress(event.value)}`;
  return `value ${event.value ?? "unknown"}`;
}

function sourceResource(index: TraceIndex, site: Site | undefined): string {
  const binding = index.resourcesById.get(site?.resourceId ?? "");
  return binding ? `Site resource: ${boundedText(binding.name || binding.id, 80)}` : "Site resource unknown";
}

function observedObject(index: TraceIndex, event: TraceEvent): string {
  // The object is recorded separately from the site resource
  const instance = index.instancesById.get(event.resourceInstanceId ?? "");
  const object = index.resourcesById.get(instance?.resourceId ?? "");
  return object && instance ? `Observed object: ${boundedText(object.name || object.id, 80)} (${boundedText(instance.id, 100)})` : "No target instance recorded";
}

function callContext(index: TraceIndex, event: TraceEvent): string {
  const call = index.callsById.get(event.callId ?? "");
  if (!call) return "No call recorded";
  const callable = index.callablesById.get(call.callableId);
  return `${boundedText(callable?.name || callable?.id || "Unknown callable", 60)} (${boundedText(call.id, 100)})`;
}

function historyRow(index: TraceIndex, event: TraceEvent, selectedId: string | null, select: (event: TraceEvent) => void,
  qualified: boolean): HTMLElement {
  const site = index.sitesById.get(event.siteId ?? "");
  const token = threadToken(index.trace, event.threadId);
  const text = [token.label, eventName(event), valueText(event, qualified), boundedText(site?.label ?? "No source site", 80),
    sourceResource(index, site), qualified ? observedObject(index, event) : "Recorded object identity unverified",
    qualified ? callContext(index, event) : "Recorded call context unverified"].join(" · ");
  const row = action(text, () => select(event));
  row.className = `history-event ${token.className}`;
  row.dataset["eventId"] = event.id;
  if (event.id === selectedId) row.setAttribute("aria-current", "true");
  return row;
}

function controls(index: TraceIndex, focus: Focus, cursor: number, actions: HistoryActions): HTMLElement {
  const result = element("div"); result.className = "focus-navigation";
  if (focus.kind === "resource" || focus.kind === "instance" || focus.kind === "pointer") {
    const previous = previousAccess(index, focus, cursor);
    const next = nextAccess(index, focus, cursor);
    const unit = focus.kind === "pointer" ? "observation" : "access";
    const back = action(`Previous ${unit}`, () => { const target = previousAccess(index, focus, actions.currentCursor()); if (target) actions.move(target.cursor); }); back.disabled = !previous;
    const forward = action(`Next ${unit}`, () => { const target = nextAccess(index, focus, actions.currentCursor()); if (target) actions.move(target.cursor); }); forward.disabled = !next;
    back.dataset["historyAction"] = "previous"; forward.dataset["historyAction"] = "next";
    result.append(back, forward);
  } else if (focus.kind === "callable") {
    const next = nextInvocation(index, focus, cursor);
    const forward = action("Next invocation", () => { const target = nextInvocation(index, focus, actions.currentCursor()); if (target) actions.move(target.cursor); }); forward.disabled = !next;
    forward.dataset["historyAction"] = "next";
    result.append(forward);
  }
  if (focus.kind === "callable" || focus.kind === "call") {
    const previous = previousAccess(index, focus, cursor);
    const next = nextAccess(index, focus, cursor);
    const back = action("Previous access", () => { const target = previousAccess(index, focus, actions.currentCursor()); if (target) actions.move(target.cursor); }); back.disabled = !previous;
    const forward = action("Next access", () => { const target = nextAccess(index, focus, actions.currentCursor()); if (target) actions.move(target.cursor); }); forward.disabled = !next;
    back.dataset["historyAction"] = "previous"; forward.dataset["historyAction"] = "next-access";
    result.append(back, forward);
  }
  const unpin = action("Unpin", actions.unpin); unpin.dataset["historyAction"] = "unpin";
  result.append(unpin);
  return result;
}

function restoreFocus(host: HTMLElement, actionId: string | undefined, eventId: string | undefined): void {
  if (host.hidden) {
    const fallback = host.parentElement?.querySelector<HTMLElement>(":not([hidden]) button:not(:disabled), :not([hidden]) [tabindex='0']");
    fallback?.focus({ preventScroll: true });
    return;
  }
  // Replacing the history keeps the active keyboard control reachable
  const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")];
  const target = buttons.find((item) => !item.disabled && (actionId ? item.dataset["historyAction"] === actionId : eventId && item.dataset["eventId"] === eventId))
    ?? buttons.find((item) => !item.disabled && item.dataset["historyAction"] === "unpin");
  if (target) target.focus({ preventScroll: true }); else host.focus({ preventScroll: true });
}

function resourceObservations(host: HTMLElement, state: ReplayState, focus: Focus, selected: TraceEvent | undefined, index: TraceIndex, actions: HistoryActions): void {
  // History stops at the cursor even when later records are available
  const observations = focusHistory(index, focus, state.cursor);
  host.append(element("h3", "Recorded observations"));
  if (!observations.length) {
    const captured = focusHistory(index, focus, index.trace.orderedEvents.length).length > 0;
    const call = focus.kind === "call" || focus.kind === "callable";
    host.append(element("p", call ? captured ? "No memory, pointer, or check observations at this cursor." : "No memory, pointer, or check observations in this recording."
      : captured ? "No observations at this cursor." : "Not captured in this recording."));
  } else {
    const list = element("div"); list.className = "history-list";
    for (const event of observations.slice(-100)) list.append(historyRow(index, event, selected?.id ?? null, actions.select, state.evidenceQualified));
    host.append(list);
    if (observations.length > 100) host.append(element("p", `Showing the last 100 of ${observations.length} observations in this prefix.`));
  }
  host.append(element("p", "Recorded observations do not establish a global memory order or a reads-from relationship."));
}

function callEvents(host: HTMLElement, state: ReplayState, focus: CallFocus, index: TraceIndex, actions: HistoryActions): void {
  const events = state.events.filter((event) => ["scopeenter", "scopeexit", "scopeabort"].includes(event.kind) && matchesFocus(index, focus, event));
  host.append(element("h3", "Recorded call events"));
  if (!events.length) { host.append(element("p", "No call events at this cursor.")); return; }
  const list = element("div"); list.className = "history-list";
  for (const event of events.slice(-100)) {
    const position = index.eventPositions.get(event.id)!;
    const row = action(`Event ${position} · ${threadToken(index.trace, event.threadId).label} · ${eventName(event)} · ${callContext(index, event)}`, () => actions.select(event));
    row.className = "history-event"; row.dataset["eventId"] = event.id;
    list.append(row);
  }
  host.append(list);
  if (events.length > 100) host.append(element("p", `Showing the last 100 of ${events.length} call events in this prefix.`));
}

function callSelection(host: HTMLElement, focus: CallFocus, selected: TraceEvent | undefined, index: TraceIndex): void {
  if (focus.kind === "callable" && !(index.invocationsByCallable.get(focus.callableId) ?? []).some((event) => focus.callId === null || event.callId === focus.callId)) {
    host.append(element("p", "No invocation entry captured."));
  } else if (selected && matchesFocus(index, focus, selected)) {
    host.append(element("p", `Selected: ${eventName(selected)} · ${boundedText(selected.id, 100)}`));
  }
}

export function renderResourceHistory(host: HTMLElement, state: ReplayState, focus: Focus | null, selected: TraceEvent | undefined, index: TraceIndex, actions: HistoryActions): void {
  const active = document.activeElement instanceof HTMLButtonElement && host.contains(document.activeElement) ? document.activeElement : null;
  const actionId = active?.dataset["historyAction"], eventId = active?.dataset["eventId"];
  host.hidden = !focus;
  if (!focus) {
    host.replaceChildren();
  } else if (focus.kind === "resource" || focus.kind === "instance") {
    host.replaceChildren(element("h2", "Pinned subject"), element("p", resourceSubject(index, focus)), controls(index, focus, state.cursor, actions));
    resourceObservations(host, state, focus, selected, index, actions);
  } else if (focus.kind === "pointer") {
    const site = index.sitesById.get(focus.siteId)!;
    host.replaceChildren(element("h2", "Pinned subject"), element("p", `Pointer site · ${boundedText(site.label, 80)} · ${boundedText(site.sourceId, 80)}:${site.range.startLine}`), controls(index, focus, state.cursor, actions));
    resourceObservations(host, state, focus, selected, index, actions);
  } else {
    host.replaceChildren(element("h2", "Pinned subject"), element("p", callSubject(index, focus)), controls(index, focus, state.cursor, actions));
    callSelection(host, focus, selected, index);
    callEvents(host, state, focus, index, actions);
    resourceObservations(host, state, focus, selected, index, actions);
  }
  if (active) restoreFocus(host, actionId, eventId);
}
