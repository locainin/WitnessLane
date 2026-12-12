// Filters the display of recorded events
// Combines category, thread, source and focus conditions
// Leaves replay reconstruction based on the full prefix

import { matchesFocus, type Focus } from "../../core/replay/focus";
import { isMemoryAccess } from "../../core/trace/memory-access";
import { replayEvidenceQualified } from "../../core/replay";
import type { TraceBundle, TraceEvent } from "../../core/trace";
import type { TraceIndex } from "../../core/trace/indexing";
import { element, threadNativeIdMap } from "../display";
import { action } from "../event-display";

export type RecordedCategory = "read" | "write" | "atomic" | "sync" | "check" | "finding";
type FilterKind = RecordedCategory | "crossing" | "pinned";
export interface RecordedFilter {
  readonly categories: ReadonlySet<RecordedCategory>;
  readonly crossing: boolean;
  readonly pinned: boolean;
  readonly language: "" | "c" | "rust";
  readonly search: string;
}
export interface RecordedFilterFacts {
  readonly categories: readonly RecordedCategory[];
  readonly crossing: boolean;
  readonly pinned: boolean;
  readonly language: "c" | "rust" | undefined;
  readonly searchValues: readonly (string | undefined)[];
}

const kinds: readonly [FilterKind, string][] = [["crossing", "Cross-language"], ["read", "Reads"], ["write", "Writes"], ["atomic", "Atomics"],
  ["sync", "Synchronization"], ["check", "Checks"], ["finding", "Failed checks"], ["pinned", "Pinned"]];
const positionsByIndex = new WeakMap<TraceIndex, Map<FilterKind, number[]>>();
const positionsByFacts = new WeakMap<readonly RecordedFilterFacts[], Map<FilterKind, number[]>>();

function matches(kind: FilterKind, event: TraceEvent, index: TraceIndex, focus: Focus | null): boolean {
  if (kind === "crossing") return index.crossings.has(event.id);
  if (kind === "read") return event.kind === "valueread";
  if (kind === "write") return event.kind === "valuewrite";
  if (kind === "atomic") return event.kind === "atomiccompareexchange" ||
    (isMemoryAccess(event) && event.memory?.atomicity === "atomic");
  if (kind === "sync") return ["barrierinit", "barrierarrive", "barrierleave", "barrierdestroy", "joincomplete"].includes(event.kind);
  if (kind === "check") return event.kind === "check";
  if (kind === "finding") return event.kind === "check" && event.passed === false;
  return focus !== null && matchesFocus(index, focus, event);
}

function eventLanguage(event: TraceEvent, index: TraceIndex): "c" | "rust" | undefined {
  const site = index.sitesById.get(event.siteId ?? "");
  const call = index.callsById.get(event.callId ?? "");
  return site?.language ?? index.callablesById.get(call?.callableId ?? "")?.language;
}

type Site = TraceBundle["siteMap"][number];
type Call = TraceBundle["calls"][number];
type Instance = TraceBundle["resourceInstances"][number];

function nameFor<T extends { name: string }>(items: ReadonlyMap<string, T>, id: string | null | undefined): string | undefined {
  return items.get(id ?? "")?.name;
}

function callableSearchValues(index: TraceIndex, site: Site | undefined, call: Call | undefined): (string | undefined)[] {
  return [site?.label, nameFor(index.callablesById, call?.callableId), nameFor(index.callablesById, site?.callableId)];
}

function resourceSearchValues(index: TraceIndex, site: Site | undefined, instance: Instance | undefined): (string | undefined)[] {
  return [nameFor(index.resourcesById, instance?.resourceId), nameFor(index.resourcesById, site?.resourceId)];
}

function searchValues(event: TraceEvent, index: TraceIndex, threads: ReadonlyMap<string, string>): (string | undefined)[] {
  const site = index.sitesById.get(event.siteId ?? "");
  const call = index.callsById.get(event.callId ?? "");
  const instance = index.instancesById.get(event.resourceInstanceId ?? "");
  return [...callableSearchValues(index, site, call), ...resourceSearchValues(index, site, instance), event.threadId, threads.get(event.threadId)];
}

function matchesDimensions(filter: RecordedFilter, facts: RecordedFilterFacts): boolean {
  return (!filter.crossing || facts.crossing) && (!filter.pinned || facts.pinned) &&
    (!filter.language || facts.language === filter.language);
}

function matchesContents(filter: RecordedFilter, facts: RecordedFilterFacts, search: string): boolean {
  return (!search || facts.searchValues.some((value) => value?.toLocaleLowerCase().includes(search))) &&
    (!filter.categories.size || facts.categories.some((kind) => filter.categories.has(kind)));
}

export function recordedFilterPredicate(filter: RecordedFilter): (facts: RecordedFilterFacts) => boolean {
  const search = filter.search.slice(0, 100).trim().toLocaleLowerCase();
  return (facts) => matchesDimensions(filter, facts) && matchesContents(filter, facts, search);
}

export function filterRecordedEvents(events: readonly TraceEvent[], index: TraceIndex, focus: Focus | null,
  filter: RecordedFilter): TraceEvent[] {
  const threads = filter.search ? threadNativeIdMap(index.trace) : new Map<string, string>();
  const categories = [...filter.categories];
  const matchesFilter = recordedFilterPredicate(filter);
  return events.filter((event) => matchesFilter({
    categories: categories.filter((kind) => matches(kind, event, index, focus)),
    crossing: filter.crossing && matches("crossing", event, index, focus), pinned: filter.pinned && matches("pinned", event, index, focus),
    language: filter.language ? eventLanguage(event, index) : undefined, searchValues: filter.search ? searchValues(event, index, threads) : [],
  }));
}

export function matchingPrefixLength(events: readonly { id: string }[], positions: ReadonlyMap<string, number>, cursor: number): number {
  // Filtered events retain recording order, so the next match can be found without scanning the prefix
  let low = 0; let high = events.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (positions.get(events[middle]!.id)! <= cursor) low = middle + 1; else high = middle;
  }
  return low;
}

export function nextMatchingPosition<T extends { id: string }>(events: readonly T[], index: { eventPositions: ReadonlyMap<string, number> }, cursor: number): number | null {
  const event = events[matchingPrefixLength(events, index.eventPositions, cursor)];
  return event ? index.eventPositions.get(event.id)! : null;
}

function positions(index: TraceIndex): Map<FilterKind, number[]> {
  const cached = positionsByIndex.get(index);
  if (cached) return cached;
  const result = new Map(kinds.filter(([kind]) => kind !== "pinned").map(([kind]) => [kind, [] as number[]]));
  for (const [position, event] of index.trace.orderedEvents.entries()) {
    for (const [kind, values] of result) if (matches(kind, event, index, null)) values.push(position + 1);
  }
  positionsByIndex.set(index, result);
  return result;
}

function prefixCount(values: readonly number[], cursor: number): number {
  let low = 0; let high = values.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (values[middle]! <= cursor) low = middle + 1; else high = middle;
  }
  return low;
}

function factPositions(facts: readonly RecordedFilterFacts[]): Map<FilterKind, number[]> {
  const cached = positionsByFacts.get(facts);
  if (cached) return cached;
  const result = new Map(kinds.map(([kind]) => [kind, [] as number[]]));
  for (const [position, fact] of facts.entries()) {
    for (const kind of fact.categories) result.get(kind)!.push(position + 1);
    if (fact.crossing) result.get("crossing")!.push(position + 1);
    if (fact.pinned) result.get("pinned")!.push(position + 1);
  }
  positionsByFacts.set(facts, result);
  return result;
}

export class RecordedFilters {
  readonly host = element("div");
  private readonly active = new Set<FilterKind>();
  private readonly buttons = new Map<FilterKind, HTMLButtonElement>();
  private readonly language = element("select");
  private readonly search = element("input");
  private readonly legend = element("span");
  private readonly other = element("details");
  private readonly otherSummary = element("summary");
  private readonly otherControls = element("div");
  private totalLabel = "recording";
  private revision = 0;
  private pinnedCounts: { index: TraceIndex; focus: Focus; positions: number[] } | null = null;

  constructor(changed: () => void, nextMatching: () => void) {
    const update = () => { this.revision++; changed(); };
    this.host.className = "replay-filter-chips";
    this.host.setAttribute("role", "group");
    this.host.setAttribute("aria-label", "Recorded prefix filters");
    this.language.setAttribute("aria-label", "Filter event source language");
    for (const [value, label] of [["", "All event source languages"], ["c", "C"], ["rust", "Rust"]]) {
      const option = element("option", label); option.value = value!; this.language.append(option);
    }
    this.language.addEventListener("change", update);
    this.search.type = "search";
    this.search.enterKeyHint = "next";
    this.search.maxLength = 100;
    this.search.placeholder = "Search names and sites";
    this.search.setAttribute("aria-label", "Search recorded names and sites");
    this.search.addEventListener("input", update);
    this.search.title = "Press Enter to jump to the next match";
    this.search.setAttribute("aria-description", this.search.title);
    this.search.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing && this.search.value.trim()) nextMatching();
    });
    this.language.title = "Source language uses the recorded event site, including for crossings";
    this.legend.title = "Categories combine. Other filters narrow results.";
    this.host.setAttribute("aria-description", this.legend.title);
    this.host.append(this.language, this.search, this.legend);
    for (const [kind, label] of kinds) {
      const control = action(`${label} (0 / 0)`, () => {
        if (this.active.has(kind)) this.active.delete(kind); else this.active.add(kind);
        update();
      });
      control.disabled = true;
      control.setAttribute("aria-pressed", "false");
      control.dataset["filter"] = kind;
      this.buttons.set(kind, control); this.host.append(control);
    }
    this.other.className = "empty-filters";
    this.other.hidden = true;
    this.other.append(this.otherSummary, this.otherControls);
    this.host.append(this.other);
  }

  setPreview(preview: boolean): void {
    this.totalLabel = preview ? "replay preview" : "recording";
  }

  reset(): void { this.active.clear(); this.language.value = ""; this.search.value = ""; this.pinnedCounts = null; this.revision++; }
  restore(filter: RecordedFilter): void {
    this.reset();
    for (const category of filter.categories) this.active.add(category);
    if (filter.crossing) this.active.add("crossing");
    if (filter.pinned) this.active.add("pinned");
    this.language.value = filter.language;
    this.search.value = filter.search;
  }
  get hasActive(): boolean { return this.active.size > 0 || !!this.language.value || !!this.search.value; }
  get version(): number { return this.revision; }

  get selection(): RecordedFilter {
    const categories = new Set<RecordedCategory>();
    for (const kind of this.active) if (kind !== "crossing" && kind !== "pinned") categories.add(kind);
    const language = this.language.value === "c" || this.language.value === "rust" ? this.language.value : "";
    return { categories, crossing: this.active.has("crossing"), pinned: this.active.has("pinned"), language, search: this.search.value };
  }

  updateFacts(facts: readonly RecordedFilterFacts[], cursor: number, pinnedAvailable: boolean): void {
    if (!pinnedAvailable && this.active.delete("pinned")) this.revision++;
    const positions = factPositions(facts);
    this.renderCounts((kind) => positions.get(kind)!, cursor, pinnedAvailable);
  }

  private renderCounts(valuesFor: (kind: FilterKind) => readonly number[], cursor: number, pinnedAvailable: boolean,
    evidenceQualified = true): void {
    // State the scope once so the counts and matching rows fit in the same pane
    this.legend.textContent = `${evidenceQualified ? "Events" : "Unverified records"} through cursor / ${this.totalLabel}`;
    let grouped = 0;
    let movedFocus: HTMLButtonElement | null = null;
    for (const [kind, name] of kinds) {
      const values = valuesFor(kind);
      const prefix = prefixCount(values, cursor);
      const control = this.buttons.get(kind)!;
      if (!evidenceQualified && kind === "crossing") {
        control.textContent = `${name} · withheld`;
        control.setAttribute("aria-label", control.textContent);
        control.title = "Process coverage is unproved";
        control.disabled = true;
        control.setAttribute("aria-pressed", "false");
      } else {
        control.textContent = `${name} ${prefix}/${values.length}`;
        control.setAttribute("aria-label", `${name}${evidenceQualified ? "" : ", unverified records"}, ${prefix} through cursor, ${values.length} in ${this.totalLabel}`);
        control.title = `${prefix} through cursor · ${values.length} in ${this.totalLabel}`;
        control.disabled = kind === "pinned" && !pinnedAvailable;
        control.setAttribute("aria-pressed", String(this.active.has(kind)));
      }
      const empty = values.length === 0 && !this.active.has(kind);
      if (empty) grouped++;
      const destination = empty ? this.otherControls : this.host;
      if (control.parentElement !== destination) {
        if (document.activeElement === control) movedFocus = control;
        if (empty) destination.append(control); else destination.insertBefore(control, this.other);
      }
    }
    this.otherSummary.textContent = `Other filters (${grouped})`;
    this.other.hidden = grouped === 0;
    // Moving a focused filter must not strand keyboard focus inside a closed disclosure
    if (movedFocus) {
      const hidden = movedFocus.parentElement === this.otherControls && !this.other.open;
      (hidden || movedFocus.disabled ? this.otherSummary : movedFocus).focus({ preventScroll: true });
    }
  }

  update(index: TraceIndex, cursor: number, focus: Focus | null): void {
    this.updatePinnedCounts(index, focus);
    const qualified = replayEvidenceQualified(index.trace);
    if (!qualified) {
      const crossing = this.active.delete("crossing");
      if (crossing) this.revision++;
    }
    const pinned = focus ? this.pinnedCounts!.positions : [];
    const counts = positions(index);
    this.renderCounts((kind) => kind === "pinned" ? pinned : counts.get(kind)!, cursor, !!focus, qualified);
  }

  private updatePinnedCounts(index: TraceIndex, focus: Focus | null): void {
    if (!focus && this.active.delete("pinned")) this.revision++;
    if (focus && (this.pinnedCounts?.index !== index || this.pinnedCounts.focus !== focus)) {
      const matching = index.trace.orderedEvents.flatMap((event, position) => matches("pinned", event, index, focus) ? [position + 1] : []);
      this.pinnedCounts = { index, focus, positions: matching };
    }
  }

  apply(events: readonly TraceEvent[], index: TraceIndex, focus: Focus | null): TraceEvent[] {
    return filterRecordedEvents(events, index, focus, this.selection);
  }
}
