// Provides shared display helpers for the workspace
// Creates elements and formats source relationship labels
// Bounds user-supplied text before it reaches the page

import type { AccessFact, BindingFact, FunctionFact, Language, ResourceFact, SourceRelationship } from "../core/source/protocol";
import type { ValidatedTrace } from "../core/trace";
import { truncateText } from "../core/text";

export type Item = { type: "connection"; fact: SourceRelationship } | { type: "function"; fact: FunctionFact }
  | { type: "resource"; fact: ResourceFact } | { type: "access"; fact: AccessFact } | { type: "binding"; fact: BindingFact };

export function boundedText(value: string, limit = 100): string {
  return truncateText(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " "), limit);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The request could not be completed.";
}

export function formatHexAddress(value: string | bigint): string {
  if (typeof value === "bigint") return `0x${value.toString(16)}`;
  try {
    return `0x${BigInt(value).toString(16)}`;
  } catch {
    return value;
  }
}

export function threadNativeIdMap(trace: ValidatedTrace): Map<string, string> {
  return new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function svgElement<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  }
  return node;
}

const activePopovers = new Set<HTMLDetailsElement>();

function isNestedPopover(details: HTMLDetailsElement): boolean {
  return !!details.parentElement?.closest("details.more-actions, details.replay-more");
}

function positionFloatingPanel(details: HTMLDetailsElement, trigger: HTMLElement, panel: HTMLElement, align: "left" | "right"): void {
  if (!details.open) return;
  if (isNestedPopover(details)) {
    panel.style.left = "";
    panel.style.top = "";
    panel.style.right = "";
    panel.style.maxHeight = "";
    return;
  }
  const margin = 8;
  const gap = 4;
  const width = document.documentElement.clientWidth;
  const height = document.documentElement.clientHeight;
  const anchor = trigger.getBoundingClientRect();
  const rect = panel.getBoundingClientRect();
  const panelWidth = rect.width;
  const desiredHeight = Math.min(panel.scrollHeight + rect.height - panel.clientHeight, Math.max(0, height - 2 * margin));
  const below = Math.max(0, Math.min(height - 2 * margin, height - margin - anchor.bottom - gap));
  const above = Math.max(0, Math.min(height - 2 * margin, anchor.top - gap - margin));
  const useBelow = desiredHeight <= below || below >= above;
  const available = useBelow ? below : above;
  // Keep the menu usable even if the trigger sits in the middle of a very short window
  const overlay = available < Math.min(96, height - 2 * margin);
  const maxHeight = overlay ? Math.max(0, height - 2 * margin) : available;
  const top = overlay ? margin : useBelow ? anchor.bottom + gap : anchor.top - gap - Math.min(desiredHeight, maxHeight);
  const preferredLeft = align === "left" ? anchor.left : anchor.right - panelWidth;
  panel.style.right = "auto";
  panel.style.left = `${Math.max(margin, Math.min(preferredLeft, width - margin - panelWidth))}px`;
  panel.style.top = `${Math.max(margin, top)}px`;
  panel.style.maxHeight = `${maxHeight}px`;
}

// Closes a <details> popover on Escape or outside click, coordinates sibling popovers, and clamps floating panels
export function bindDismissibleDetails(
  details: HTMLDetailsElement,
  trigger?: HTMLElement,
  options?: { readonly panel?: HTMLElement; readonly align?: "left" | "right" },
): { readonly dispose: () => void; readonly position: () => void } {
  const summary = trigger ?? details.querySelector<HTMLElement>(":scope > summary");
  const panel = options?.panel;
  const align = options?.align ?? "right";
  const controller = new AbortController();
  const { signal } = controller;
  let observer: ResizeObserver | null = null;
  const position = (): void => {
    if (panel && summary) positionFloatingPanel(details, summary, panel, align);
  };
  const dispose = (): void => {
    activePopovers.delete(details);
    observer?.disconnect();
    observer = null;
    controller.abort();
  };
  activePopovers.add(details);
  details.addEventListener("toggle", () => {
    if (!details.open) return;
    // Close unrelated popovers while keeping ancestor/descendant nesting intact
    for (const other of activePopovers) {
      if (other !== details && other.open && !details.contains(other) && !other.contains(details)) {
        other.open = false;
      }
    }
    position();
  }, { signal });
  if (panel && summary) {
    // Reposition immediately on click microtask to eliminate the 1-frame jump before async toggle fires
    summary.addEventListener("click", () => queueMicrotask(position), { signal });
    window.addEventListener("resize", () => { if (details.open) position(); }, { signal });
    window.addEventListener("scroll", (event) => {
      if (!details.open) return;
      if (event.target instanceof Node && panel.contains(event.target)) return;
      position();
    }, { capture: true, signal });
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => { if (details.open) position(); });
      observer.observe(summary);
      observer.observe(panel);
      if (details.parentElement) observer.observe(details.parentElement);
    }
  }
  document.addEventListener("pointerdown", (event) => {
    if (!details.isConnected) { dispose(); return; }
    if (!details.open || !(event.target instanceof Node) || details.contains(event.target)) return;
    const returnFocus = details.contains(document.activeElement);
    details.open = false;
    // Let an outside control keep focus while restoring it after a click on empty space
    if (returnFocus && summary) setTimeout(() => {
      if (!details.open && document.activeElement === document.body) summary.focus();
    }, 0);
  }, { signal });
  document.addEventListener("keydown", (event) => {
    if (!details.isConnected) { dispose(); return; }
    if (!details.open || event.key !== "Escape") return;
    // Let an open nested popover handle Escape first instead of closing both and losing focus
    for (const other of activePopovers) {
      if (other !== details && other.open && details.contains(other)) return;
    }
    event.preventDefault();
    details.open = false;
    summary?.focus();
  }, { signal });
  return { dispose, position };
}

export function language(value: Language): string {
  return value === "c" ? "C" : "Rust";
}

function kind(value: SourceRelationship["kind"]): string {
  return {
    declares: "Declares",
    "symbol-match": "Symbol match",
    "direct-call": "Direct call",
    "callback-argument": "Callback argument",
    "unresolved-indirect": "Unresolved indirect call",
  }[value];
}

export function relationshipLabel(fact: SourceRelationship): string {
  if (fact.kind === "direct-call" || fact.kind === "unresolved-indirect") {
    if (fact.callForm === "method") return "Method call";
    if (fact.callForm === "qualified") return "Qualified call";
    if (fact.callForm === "macro") return "Macro invocation";
    if (fact.callForm === "pointer-expression") return "Pointer-expression call";
  }
  return kind(fact.kind);
}

export function findFunction(byId: Map<string, FunctionFact>, id: string | null): FunctionFact | undefined {
  return id ? byId.get(id) : undefined;
}
