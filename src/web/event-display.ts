// Creates replay action buttons and navigation controls
// Formats readable names for recorded event kinds
// Shares event labels across the viewer

import type { TraceEvent } from "../core/trace";
import { bindDismissibleDetails, element } from "./display";

export function action(label: string, callback: () => void): HTMLButtonElement {
  const result = element("button", label);
  result.type = "button";
  result.addEventListener("click", callback);
  return result;
}

export function navigationMenu(...buttons: HTMLButtonElement[]): { readonly menu: HTMLDetailsElement; readonly dispose: () => void } {
  const menu = element("details"); menu.className = "replay-more";
  const body = element("div"); body.className = "replay-more-body";
  body.append(...buttons);
  const summary = element("summary", "More navigation");
  menu.append(summary, body);
  // Compact checkboxes and loop settings stay open while editing
  for (const button of buttons) button.addEventListener("click", () => {
    if (button.contains(document.activeElement) || document.activeElement === document.body) summary.focus();
    menu.open = false;
  });
  const { dispose } = bindDismissibleDetails(menu, summary, body, "left");
  return { menu, dispose };
}

export function eventName(event: TraceEvent): string {
  const provenance = event.provenance;
  if (provenance) {
    switch (provenance.phase) {
      case "storage-begin": return "Storage lifetime begins · diagnostic";
      case "storage-end": return "Storage lifetime ends · diagnostic";
      case "attempt": return `Pointer ${provenance.operation} attempt · diagnostic`;
      case "effect": return "Pointer effect · diagnostic";
      case "completion": return "Pointer operation returned · diagnostic";
      case "error": return "Pointer operation error · diagnostic";
    }
  }
  if (event.indirectCall) return "Indirect call attempt";
  if (event.kind === "heapfreeattempt" && event.heap && "operation" in event.heap && event.heap.operation === "realloc") {
    return "Reallocation attempt";
  }
  if (event.kind === "heapfreeattempt" && event.heap && "allocator" in event.heap &&
      event.heap.allocator === "c-malloc" && event.heap.address === "0" &&
      "allocationId" in event.heap && event.heap.allocationId === null) return "free(NULL) · no-op";
  if (event.kind === "heapfreecomplete" && event.heap && "released" in event.heap && event.heap.released === false) {
    return "Reallocation completed · no release";
  }
  if (event.kind === "heapfreecomplete" && event.heap && "released" in event.heap && event.heap.released === true) {
    return "Reallocation completed · old generation released";
  }
  return ({ threadstart: "Thread start", threadend: "Thread end", scopeenter: "Scope enter", scopeexit: "Scope exit", scopeabort: "Scope abort", valueread: "Read", valuewrite: "Write", atomiccompareexchange: "Compare-exchange", atomicrmw: "Atomic update", atomicfence: "Atomic fence", comparison: "Comparison", callsite: "Function call", heapallocate: "Heap allocation", heapfreeattempt: "Heap release attempt", heapfreecomplete: "Deallocation call returned", heapaccess: "Heap access attempt", pointervalue: "Pointer value", barrierinit: "Barrier initialize", barrierarrive: "Barrier arrive", barrierleave: "Barrier leave", barrierdestroy: "Barrier destroy", check: "Check", joincomplete: "Join complete", captureend: "Capture end", status: "Status", provenance: "Provenance observation" })[event.kind];
}
