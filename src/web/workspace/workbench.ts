// Coordinates the source map and recording workbench
// Keeps tab selection and visible views in sync
// Routes workspace actions to the selected view

import { projectGraph } from "../../core/graph";
import type { FunctionFact, Inspection, SourceRelationship } from "../../core/source/protocol";
import { renderDetail, renderEmptyDetail } from "./detail";
import { element, findFunction, language, relationshipLabel, type Item } from "../display";
import { createGraphView } from "../graph/view";
import { createSourceContext, type SourceContextView } from "../source/context";
import { WorkspaceLayout } from "./layout";

function connectionRoute(fact: SourceRelationship, byId: Map<string, FunctionFact>): string {
  const from = byId.get(fact.fromId);
  if (fact.kind === "declares") return `${from?.name ?? fact.symbol} · ${language(fact.fromLanguage)} declaration`;
  const to = findFunction(byId, fact.toId);
  const caller = findFunction(byId, fact.callerId);
  const destination = fact.toLanguage ? language(fact.toLanguage) : "unresolved";
  const suffix = caller && caller.id !== from?.id ? ` · caller ${caller.name}` : "";
  return `${from?.name ?? "Unresolved"} → ${to?.name ?? "unresolved"} · ${language(fact.fromLanguage)} → ${destination}${suffix}`;
}

function createRow(item: Item, byId: Map<string, FunctionFact>, names: Map<string, string>, select: () => void): HTMLButtonElement {
  const button = element("button");
  button.type = "button";
  button.className = "fact-row";
  button.dataset["factId"] = item.fact.id;
  button.setAttribute("role", "option");
  button.setAttribute("aria-selected", "false");
  button.tabIndex = -1;
  const label = item.type === "connection" ? item.fact.symbol
    : item.type === "function" || item.type === "resource" ? item.fact.name
    : names.get(item.fact.resourceId) ?? "Resource";
  const metaText = item.type === "connection" ? `${relationshipLabel(item.fact)} · ${item.fact.status} · line ${item.fact.range.startLine}`
    : item.type === "binding" ? `Address binding · ${item.fact.status} · line ${item.fact.range.startLine}`
    : `${language(item.fact.language)} · ${item.fact.kind} · line ${item.fact.range.startLine}`;
  const title = element("span", label);
  title.className = "row-title";
  const meta = element("span", metaText);
  meta.className = "row-meta";
  button.append(title);
  if (item.type === "connection") {
    const direction = element("span", connectionRoute(item.fact, byId));
    direction.className = "row-route";
    button.append(direction);
  }
  button.append(meta);
  button.addEventListener("click", select);
  return button;
}

type View = "connections" | "functions";

export function setTab(tab: HTMLButtonElement, selected: boolean): void {
  tab.setAttribute("aria-selected", String(selected));
  tab.tabIndex = selected ? 0 : -1;
}

function nextIndex(key: string, index: number, count: number): number | null {
  if (key === "ArrowDown") return Math.min(index + 1, count - 1);
  if (key === "ArrowUp") return Math.max(index - 1, 0);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

export class Workbench {
  private readonly byId: Map<string, FunctionFact>;
  private readonly names: Map<string, string>;
  private readonly allItems: Item[];
  private readonly list = element("div");
  private readonly listCount = element("span");
  private readonly detail = element("section");
  private readonly source: SourceContextView;
  private readonly graphHost = element("div");
  private readonly connectionsTab = element("button", "Connections");
  private readonly functionsTab = element("button", "Functions");
  private readonly layout = new WorkspaceLayout();
  private graph: ReturnType<typeof createGraphView> | null = null;
  private selectedId: string | null = null;
  private view: View = "connections";
  private expanded = false;
  private showExternal = false;
  private focusId: string | null = null;
  private graphFocusId: string | null = null;
  private items: Item[] = [];
  private buttons: HTMLButtonElement[] = [];

  constructor(private readonly container: HTMLElement, private readonly inspection: Inspection, private readonly identity: object = inspection) {
    this.byId = new Map(inspection.functions.map((fact) => [fact.id, fact]));
    this.names = new Map(inspection.resources.map((fact) => [fact.id, fact.name]));
    this.allItems = [
      ...inspection.relationships.map((fact): Item => ({ type: "connection", fact })),
      ...inspection.resources.map((fact): Item => ({ type: "resource", fact })),
      ...inspection.accesses.map((fact): Item => ({ type: "access", fact })),
      ...inspection.bindings.map((fact): Item => ({ type: "binding", fact })),
      ...inspection.functions.map((fact): Item => ({ type: "function", fact })),
    ];
    this.source = createSourceContext(inspection.canonicalText, "Original source", (offset) => {
      const matches = this.allItems.filter((item) => item.fact.range.start <= offset && offset < item.fact.range.end)
        .sort((left, right) => (left.fact.range.end - left.fact.range.start) - (right.fact.range.end - right.fact.range.start));
      if (matches[0]) this.select(matches[0].fact.id, true);
    });
    this.mount();
  }

  private mount(): void {
    const upper = element("div");
    upper.className = "map-upper";
    this.graphHost.className = "graph-host";
    const inspector = element("aside");
    inspector.className = "inspector";
    const inspectorHead = element("div");
    inspectorHead.className = "inspector-head";
    inspectorHead.append(element("span", "SELECTED EVIDENCE"));
    this.detail.className = "detail-pane";
    this.detail.setAttribute("aria-label", "Selected detail");
    inspector.append(inspectorHead, this.detail, this.source.host);
    upper.append(this.graphHost, inspector);
    this.layout.split(upper, this.graphHost, inspector, { key: "source-inspector", label: "Inspector", orientation: "vertical", initial: 23, min: 15, max: 70 });

    const evidence = element("section");
    evidence.className = "evidence-pane";
    const head = element("div");
    head.className = "evidence-head";
    const tabs = element("div");
    tabs.className = "tabs evidence-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Source facts");
    for (const [button, id] of [[this.connectionsTab, "connections-tab"], [this.functionsTab, "functions-tab"]] as const) {
      button.type = "button";
      button.id = id;
      button.setAttribute("role", "tab");
      button.setAttribute("aria-controls", "fact-list");
      tabs.append(button);
    }
    const label = element("span", "SOURCE EVIDENCE");
    label.className = "evidence-label";
    head.append(tabs, label, this.listCount);
    this.list.id = "fact-list";
    this.list.className = "fact-list";
    this.list.setAttribute("role", "listbox");
    this.list.tabIndex = -1;
    evidence.append(head, this.list);
    this.container.replaceChildren(upper, evidence);
    this.list.addEventListener("keydown", (event) => this.listKey(event));
    this.connectionsTab.addEventListener("click", () => this.changeView("connections"));
    this.functionsTab.addEventListener("click", () => this.changeView("functions"));
    tabs.addEventListener("keydown", (event) => this.tabKey(event));
    this.renderGraph();
    this.changeView("connections");
    const initial = this.allItems.find((item) => item.fact.id === this.graphFocusId) ??
      this.items.find((item) => this.graph?.hasEvidence(item.fact.id));
    if (initial) this.select(initial.fact.id);
    else renderEmptyDetail(this.detail, this.inspection.diagnostics);
  }

  private renderGraph(): void {
    const active = document.activeElement;
    const focusedControl = active instanceof HTMLElement && this.graphHost.contains(active) ? active.dataset["mapControl"] : undefined;
    // Release observers before replacing the visible graph
    this.graph?.dispose();
    const projection = projectGraph(this.inspection, { mode: this.expanded ? "all" : "focus", showExternal: this.showExternal, ...(this.focusId ? { focusId: this.focusId } : {}) });
    this.graphFocusId = projection.focusId;
    this.graph = createGraphView(projection, (id) => this.select(id, true), false, undefined, this.identity, this.inspection);
    const filters = element("div");
    filters.className = "map-filters";
    const mode = element("button", this.expanded ? "Focus neighborhood" : "Show all");
    mode.type = "button";
    mode.dataset["mapControl"] = "mode";
    mode.addEventListener("click", () => { this.expanded = !this.expanded; this.renderGraph(); });
    const externalLabel = element("label");
    const external = element("input");
    external.type = "checkbox";
    external.dataset["mapControl"] = "external";
    external.checked = this.showExternal;
    external.addEventListener("change", () => { this.showExternal = external.checked; this.renderGraph(); });
    externalLabel.append(external, document.createTextNode(" Declarations and external targets"));
    const reset = element("button", "Reset workspace");
    reset.type = "button";
    reset.dataset["mapControl"] = "reset";
    reset.addEventListener("click", () => this.layout.reset());
    filters.append(mode, externalLabel, reset);
    // Keep the shared region uncertainty visible without repeating it on every card
    const uncertainRegion = this.inspection.regions.some((region) => region.status !== "resolved" || region.buildParticipation !== "source");
    // The model also flags facts whose region is missing
    const uncertainNode = projection.nodes.some((node) => node.buildUnconfirmed);
    if (uncertainRegion || uncertainNode) {
      const status = element("span", "Source regions · build participation unconfirmed");
      status.className = "region-badge";
      filters.append(status);
    }
    this.graph.pane.prepend(filters);
    this.graphHost.replaceChildren(this.graph.pane);
    this.graph.select(this.selectedId);
    // Replacing the graph must keep the same keyboard control active
    if (focusedControl) [mode, external, reset].find((control) => control.dataset["mapControl"] === focusedControl)?.focus({ preventScroll: true });
  }

  dispose(): void {
    this.graph?.dispose();
    this.graph = null;
    this.source.clear();
  }

  private select(id: string, changeView = false, focus = false): void {
    const item = this.allItems.find((entry) => entry.fact.id === id);
    if (!item) return;
    this.selectedId = id;
    this.focusGraph(id);
    const desired: View = item.type === "function" ? "functions" : "connections";
    if (changeView && desired !== this.view) this.changeView(desired);
    this.highlightRow(id);
    this.graph?.select(id);
    renderDetail(this.detail, item, this.inspection, this.byId, this.source.reveal);
    this.source.show(item.fact.range);
    if (focus) this.buttons[this.items.findIndex((entry) => entry.fact.id === id)]?.focus();
  }

  private focusGraph(id: string): void {
    if (this.graph && !this.graph.hasEvidence(id)) { this.focusId = id; this.renderGraph(); }
  }

  private highlightRow(id: string | null): void {
    // A selection in another source tab must not remove this list's tab stop.
    const selectedIndex = this.items.findIndex((item) => item.fact.id === id);
    const entryIndex = selectedIndex < 0 ? 0 : selectedIndex;
    this.buttons.forEach((button, index) => {
      const selected = this.items[index]?.fact.id === id;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = index === entryIndex ? 0 : -1;
    });
  }

  private changeView(view: View): void {
    this.view = view;
    const isConnections = view === "connections";
    setTab(this.connectionsTab, isConnections);
    setTab(this.functionsTab, !isConnections);
    this.list.setAttribute("aria-label", isConnections ? "Connections" : "Functions");
    this.items = this.allItems.filter((item) => isConnections ? item.type !== "function" : item.type === "function");
    this.listCount.textContent = `${this.items.length} records`;
    this.buttons = this.items.map((item) => createRow(item, this.byId, this.names, () => this.select(item.fact.id)));
    this.list.replaceChildren(...this.buttons);
    if (!this.items.length) this.list.append(element("p", isConnections ? "No connections found in this source." : "No functions found in this source."));
    this.highlightRow(this.selectedId);
  }

  private listKey(event: KeyboardEvent): void {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const next = nextIndex(event.key, this.buttons.indexOf(event.target), this.items.length);
    if (next === null) return;
    event.preventDefault();
    const item = this.items[next];
    if (item) this.select(item.fact.id, false, true);
  }

  private tabKey(event: KeyboardEvent): void {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const target = event.key === "Home" ? this.connectionsTab : event.key === "End" ? this.functionsTab
      : event.key === "ArrowLeft" || event.key === "ArrowRight"
        ? event.target === this.connectionsTab ? this.functionsTab : this.connectionsTab : null;
    if (!target) return;
    event.preventDefault(); target.click(); target.focus();
  }
}

// Keep one cleanup handle for each mounted inspection
const mounted = new WeakMap<HTMLElement, Workbench>();

export function disposeInspection(container: HTMLElement): void {
  mounted.get(container)?.dispose();
  mounted.delete(container);
}

function inspectionSummary(inspection: Inspection): string {
  const languages = inspection.detection.languages.map(language).join(" + ") || "Language unresolved";
  const entry = {
    c: "C entry point",
    rust: "Rust entry point",
    none: "No entry point",
    ambiguous: "Ambiguous entry point",
    unresolved: "Entry point unresolved",
  }[inspection.detection.entryPoint.kind];
  return [languages, entry, "Source", ...(inspection.detection.status === "partial" ? ["Partial"] : [])].join(" · ");
}

export function clearInspection(container: HTMLElement, detection: HTMLElement): void {
  disposeInspection(container);
  container.replaceChildren(element("p", "Open a source file to explore its relationships"));
  container.firstElementChild?.classList.add("empty-workspace");
  detection.textContent = "Awaiting inspection";
}

export function renderInspection(container: HTMLElement, detection: HTMLElement, inspection: Inspection, identity: object = inspection): void {
  disposeInspection(container);
  detection.textContent = inspectionSummary(inspection);
  mounted.set(container, new Workbench(container, inspection, identity));
}
