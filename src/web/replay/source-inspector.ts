// Owns recorded and original source panes for the active recording
// Retires source actions when a different recording replaces their owner

import type { CompilerInventory } from "../../core/capture/compiler-inventory";
import type { TraceBundle } from "../../core/trace";
import { element } from "../display";
import { action } from "../event-display";
import { createSourceContext, type SourceContextView } from "../source/context";
import { compilerPoint, compilerSourceSites, sourceSelection } from "../source/selection";

type Site = TraceBundle["siteMap"][number];
type Source = SourceContextView;
type SourceSelection = ReturnType<typeof sourceSelection>;

export class ReplaySourceInspector {
  private owner: Pick<TraceBundle, "sources"> | null = null;
  private generation = 0;
  private sourceId: string | null = null;
  private source: Source | null = null;
  private originalSourceKey: string | null = null;
  private originalSource: Source | null = null;
  private compilerSites = compilerSourceSites();

  constructor(private readonly host: HTMLElement, private readonly select: (sourceId: string, offset: number, original: boolean) => void) {}

  setCompilerInventory(inventory?: CompilerInventory): void { this.compilerSites = compilerSourceSites(inventory); }

  isCompilerSite(id: string): boolean { return this.compilerSites.has(id); }

  owns(trace: Pick<TraceBundle, "sources">): boolean { return this.owner === trace; }

  clear(): void {
    // Incrementing invalidates buttons retained from the previous recording
    this.generation++;
    this.owner = null;
    this.source?.clear(); this.clearOriginal();
    this.sourceId = null; this.source = null;
    this.host.replaceChildren();
  }

  revealSelection(): void {
    // Open the mapped original when it exists, otherwise the recorded source
    const source = this.originalSource ?? this.source;
    if (!source) return;
    source.pane.open = true;
    // Leave room for the nearby lines and the controls at the inspector's edge
    source.host.querySelector(".source-excerpt mark")?.scrollIntoView({ block: "center", inline: "nearest" });
  }

  private primary(snapshot: TraceBundle["sources"][number]): Source {
    if (this.source && this.sourceId === snapshot.id) return this.source;
    const wasOpen = this.source?.pane.open ?? false;
    this.source?.clear(); this.source?.host.remove();
    const source: Source = createSourceContext(snapshot.text, "Recorded source", (offset) => {
      if (this.source === source) this.select(snapshot.id, offset, false);
    }, "Selected recorded excerpt");
    this.source = source;
    source.pane.open = wasOpen;
    this.sourceId = snapshot.id;
    this.host.append(this.source.host);
    return this.source;
  }

  private clearOriginal(): void {
    this.originalSource?.clear(); this.originalSource?.host.remove();
    this.originalSourceKey = null; this.originalSource = null;
  }

  private original(snapshot: TraceBundle["sources"][number], functionContext = false): Source {
    const key = `${functionContext}:${snapshot.id}`;
    if (this.originalSource && this.originalSourceKey === key) return this.originalSource;
    this.clearOriginal();
    const source: Source = createSourceContext(snapshot.text, functionContext ? "Original function source" : "Original recorded source",
      (offset) => { if (this.originalSource === source) this.select(snapshot.id, offset, true); },
      functionContext ? "Original function context" : "Selected original mapping excerpt");
    this.originalSource = source;
    this.originalSourceKey = key;
    this.host.prepend(this.originalSource.host);
    return this.originalSource;
  }

  show(site: Site, trace: Pick<TraceBundle, "sources">, compiler?: { originalFunction: Site["original"] }): HTMLElement[] {
    if (this.owner !== trace) { this.clear(); this.owner = trace; }
    const generation = this.generation;
    const snapshot = trace.sources.find((item) => item.id === site.sourceId);
    if (!snapshot) { this.clear(); return []; }
    const mapping = site.original;
    const original = mapping && trace.sources.find((item) => item.id === mapping.sourceId);
    const compilerLine = compilerPoint(this.compilerSites, site.id, false);
    const shown = sourceSelection(snapshot.text, site.range, compilerLine);
    const authoredLine = original && mapping ? sourceSelection(original.text, mapping.range,
      compilerPoint(this.compilerSites, site.id, true)) : null;
    if (original && authoredLine) {
      this.original(original).show(authoredLine.range, authoredLine.anchor, authoredLine.point);
      if (this.source) this.primary(snapshot).show(shown.range, shown.anchor, shown.point);
    } else {
      this.clearOriginal();
      this.primary(snapshot).show(shown.range, shown.anchor, shown.point);
    }
    const show = action(`Show ${original || this.isCompilerSite(site.id) ? "instrumented" : "recorded"} source · line ${site.range.startLine}`, () => {
      if (this.owner !== trace || this.generation !== generation) return;
      if (this.originalSource) this.originalSource.pane.open = false;
      this.primary(snapshot).reveal(shown.range, shown.anchor, shown.point);
    });
    show.className = "location-button";
    if (original && authoredLine) {
      return [show, this.originalAction(original, authoredLine),
        element("p", "Original location follows the recorded instrumentation mapping.")];
    }
    if (compiler) {
      const context = compiler.originalFunction;
      const authored = context && trace.sources.find((item) => item.id === context.sourceId);
      const note = element("p", "No original source location was recorded for this operation.");
      return authored && context ? [show, this.originalAction(authored, sourceSelection(authored.text, context.range, false), true), note] : [show, note];
    }
    return [show];
  }

  private originalAction(snapshot: TraceBundle["sources"][number], shown: SourceSelection, functionContext = false): HTMLElement {
    const owner = this.owner, generation = this.generation;
    const show = action(`Show original ${functionContext ? "function" : "mapping"} · line ${shown.range.startLine}`, () => {
      if (this.owner !== owner || this.generation !== generation) return;
      const original = this.original(snapshot, functionContext);
      if (this.source) this.source.pane.open = false;
      original.reveal(shown.range, shown.anchor, shown.point);
    });
    show.className = "location-button";
    return show;
  }
}
