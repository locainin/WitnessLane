// Renders controls for following a recorded subject
// Offers object, pointer and call focus when evidence exists
// Connects pin actions to the shared replay state

import { createFocus, type Focus } from "../../../core/replay/focus";
import type { TraceEvent } from "../../../core/trace";
import type { TraceIndex } from "../../../core/trace/indexing";
import { boundedText, element } from "../../display";
import { action } from "../../event-display";

function option(value: string, label: string): HTMLOptionElement {
  const result = element("option", boundedText(label, 120));
  result.value = value;
  return result;
}

function sameFocus(left: Focus | null, right: Focus): boolean {
  if (!left) return false;
  if (right.kind === "instance") return (left.kind === "instance" || left.kind === "resource") && left.instanceId === right.instanceId;
  if (right.kind === "pointer") return left.kind === "pointer" && left.siteId === right.siteId;
  // One invocation does not include the observed descendants of a call tree
  if (right.kind === "call") return left.kind === "call" && left.callId === right.callId;
  return JSON.stringify(left) === JSON.stringify(right);
}

function focusAction(label: string, current: Focus | null, candidate: Focus, pin: (focus: Focus | null) => void): HTMLButtonElement {
  const active = sameFocus(current, candidate);
  return action(`${active ? "Unpin" : "Pin"} ${label}`, () => pin(active ? null : candidate));
}

function resourcePicker(index: TraceIndex, id: string, pin: (focus: Focus | null) => void): HTMLElement {
  const instances = index.instancesByResource.get(id) ?? [];
  const section = element("div"); section.className = "focus-choice";
  const select = element("select"); select.setAttribute("aria-label", "Resource instance");
  // Multiple instances require an explicit choice
  if (instances.length > 1) select.append(option("", "Choose a recorded instance"));
  for (const instance of instances) select.append(option(instance.id, `${instance.id}${instance.address ? ` · address ${instance.address}` : ""}`));
  if (!instances.length) select.append(option("", "No instance recorded"));
  const submit = action("Pin resource", () => pin(createFocus(index, { kind: "resource", resourceId: id, instanceId: select.value || null })));
  submit.disabled = instances.length > 1;
  select.addEventListener("change", () => { submit.disabled = instances.length > 1 && !select.value; });
  const resource = index.resourcesById.get(id)!;
  section.append(element("h3", `Resource · ${boundedText(resource.name || resource.id, 80)}`), select, submit);
  return section;
}

function callablePicker(index: TraceIndex, id: string, pin: (focus: Focus | null) => void): HTMLElement {
  const section = element("div"); section.className = "focus-choice";
  const select = element("select"); select.setAttribute("aria-label", "Invocation");
  select.append(option("", "All invocations (no descendants)"));
  for (const call of index.callsByCallable.get(id) ?? []) select.append(option(call.id, `${call.id} · ${call.threadId} · this invocation only`));
  const submit = action("Pin all invocations (no descendants)", () => pin(createFocus(index, { kind: "callable", callableId: id, callId: select.value || null })));
  select.addEventListener("change", () => { submit.textContent = select.value ? "Pin this invocation only" : "Pin all invocations (no descendants)"; });
  const callable = index.callablesById.get(id)!;
  section.append(element("h3", `Callable · ${boundedText(callable.name || callable.id, 80)}`), select, submit);
  return section;
}

export function renderSubjectChoices(detail: HTMLElement, index: TraceIndex, id: string, pin: (focus: Focus | null) => void): void {
  const site = index.sitesById.get(id);
  const resourceId = index.resourcesById.has(id) ? id : site?.resourceId;
  const callableId = index.callablesById.has(id) ? id : site?.callableId;
  if (resourceId) detail.append(resourcePicker(index, resourceId, pin));
  if (callableId) detail.append(callablePicker(index, callableId, pin));
}

export function renderEventFocusActions(detail: HTMLElement, event: TraceEvent, focus: Focus | null, pin: (focus: Focus | null) => void): void {
  const controls = element("div"); controls.className = "focus-choice";
  if (event.resourceInstanceId) controls.append(focusAction("observed object", focus, { kind: "instance", instanceId: event.resourceInstanceId }, pin));
  if (event.kind === "pointervalue" && event.siteId) controls.append(focusAction("pointer site", focus, { kind: "pointer", siteId: event.siteId }, pin));
  if (event.callId) controls.append(focusAction("invocation and observed descendants", focus, { kind: "call", callId: event.callId }, pin));
  if (controls.childElementCount) detail.append(controls);
}
