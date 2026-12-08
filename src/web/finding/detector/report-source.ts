// Keeps report source links tied to the recording that created them
// Opens source excerpts in the report or finding evidence pane

import type { DetectorFrame, NativeRecordingBundle, RecordedSourceMap } from "../../../core/recording/native";
import { authoredFrame } from "../../../core/replay/evidence-query";
import type { SourceRange } from "../../../core/source/protocol";
import type { ValidatedTrace } from "../../../core/trace";
import { boundedText, element, language } from "../../display";
import { action } from "../../event-display";
import { createSourceContext, type SourceContextView } from "../../source/context";
import { compilerPoint, compilerSourceSites, sourceSelection } from "../../source/selection";
import { detectorFrameLabel } from "./format";

export class DetectorSourceNavigation {
  private readonly focusSource = element("div");
  private readonly sourceHost = element("div");
  private reportContent: HTMLElement | null = null;
  private source: SourceContextView | null = null;
  private compilerSites = compilerSourceSites();
  private generation = 0;

  constructor(private readonly context: () => { trace: ValidatedTrace | null; sourceMaps: readonly RecordedSourceMap[] | undefined },
    private readonly host: HTMLElement, private readonly prepareNavigation: () => void, private readonly focusingFinding: () => boolean,
    private readonly evidencePane: () => HTMLElement, private readonly showReport: (index: number, cycleIndex: number) => void) {
    this.focusSource.className = "finding-source";
    this.focusSource.hidden = true;
  }

  set(inventory: NativeRecordingBundle["compilerInventory"]): void {
    // Old links can outlive their recording in the DOM
    this.generation++;
    this.clearSource();
    this.compilerSites = compilerSourceSites(inventory);
  }

  clearSource(): void {
    this.source?.clear(); this.source = null; this.sourceHost.replaceChildren();
  }

  mountReport(content: HTMLElement): void {
    this.reportContent = content;
    content.append(this.sourceHost);
    this.focusSource.hidden = true;
  }

  siteLink(id: string, label: string, destination: HTMLElement = this.host): HTMLButtonElement | null {
    const site = this.context().trace?.bundle.siteMap.find((item) => item.id === id);
    if (!site) return null;
    const { sourceId, range } = site.original ?? site;
    const point = compilerPoint(this.compilerSites, id, !!site.original);
    const generation = this.generation;
    return action(`${label} · line ${range.startLine}`, () => {
      if (this.generation !== generation) return;
      this.prepareNavigation();
      if (this.sourceHost.parentElement !== destination) destination.append(this.sourceHost);
      this.showSource(sourceId, range, point);
    });
  }

  frameLink(frame: DetectorFrame, focusIndex?: number, cycleIndex = 0): HTMLButtonElement {
    // Use the same snapshot and line for the link label and its destination
    const generation = this.generation;
    const { trace, sourceMaps } = this.context();
    const mapped = trace ? authoredFrame(trace.bundle, frame, sourceMaps) : frame;
    const { sourceId, range } = mapped;
    const original = sourceId === "original";
    const destination = original ? "original" : "recorded";
    const label = original ? `${boundedText(frame.function ?? "Unknown function")} · original line ${range!.startLine}`
      : detectorFrameLabel(frame);
    // Only attribute a language when the recorded sites enclosing this line agree
    const languages = new Set(focusIndex === undefined ? [] : trace?.bundle.siteMap.filter((site) =>
      site.sourceId === frame.sourceId && site.range.startLine <= frame.range!.startLine
      && frame.range!.endLine <= site.range.endLine).map((site) => site.language));
    const [sourceLanguage] = languages;
    const sourceLabel = sourceLanguage && languages.size === 1 ? `${language(sourceLanguage)} · ${label}` : label;
    const link = action(focusIndex === undefined ? "Show source" : sourceLabel, () => {
      if (this.generation !== generation) return;
      const inline = focusIndex !== undefined && this.focusingFinding();
      if (inline) {
        this.prepareNavigation();
        this.focusSource.hidden = false;
        this.evidencePane().append(this.focusSource);
        this.focusSource.append(this.sourceHost);
      } else if (focusIndex !== undefined) this.showReport(focusIndex, cycleIndex);
      else {
        this.prepareNavigation();
        const target = this.reportContent ?? this.host;
        if (this.sourceHost.parentElement !== target) target.append(this.sourceHost);
      }
      this.showSource(sourceId!, range!, false, !inline);
      if (inline) {
        // Open source inside the same evidence scrollport without moving the step controls
        const pane = this.evidencePane();
        const mark = this.focusSource.querySelector("mark") ?? this.focusSource;
        pane.scrollTop += mark.getBoundingClientRect().top - pane.getBoundingClientRect().top - 8;
      }
    });
    link.className = "location-button";
    link.setAttribute("aria-label", `Show ${destination} source · line ${range!.startLine}`);
    return link;
  }

  clearFocusSource(): void {
    if (this.sourceHost.parentElement !== this.focusSource) return;
    this.source?.clear();
    this.source = null;
    this.sourceHost.replaceChildren();
    this.sourceHost.remove();
    this.focusSource.hidden = true;
    this.focusSource.remove();
  }

  private showSource(sourceId: string, range: SourceRange, compilerPoint = false, reveal = true): void {
    const snapshot = this.context().trace?.bundle.sources.find((source) => source.id === sourceId);
    if (!snapshot) return;
    this.source?.clear();
    this.source = createSourceContext(snapshot.text, "Recorded source", undefined, "Selected recorded excerpt");
    this.sourceHost.replaceChildren(this.source.host);
    const selected = sourceSelection(snapshot.text, range, compilerPoint);
    this.source.show(selected.range, selected.anchor, selected.point);
    if (reveal) this.source.host.scrollIntoView({ block: "nearest" });
  }
}
