// Renders source excerpts around selected evidence
// Highlights the selected range and maintains its scroll anchor
// Supports recorded and authored source locations

import type { SourceRange } from "../../core/source/protocol";
import { splitsUnicodeCharacter } from "../../core/text";
import { element } from "../display";
import { createSourceReader } from "./reader";
import { copyControl } from "./copy";
import { colorExcerpt } from "./tokens";

export type ShowSource = (range: Readonly<SourceRange>, anchor?: number, compilerPoint?: boolean) => void;

export interface SourceContextView {
  readonly host: HTMLDivElement;
  readonly pane: HTMLDetailsElement;
  readonly show: ShowSource;
  readonly reveal: ShowSource;
  readonly clear: () => void;
}

function caretAtPoint(event: MouseEvent): { node: Node; offset: number } | null {
  if (document.caretPositionFromPoint) {
    const caret = document.caretPositionFromPoint(event.clientX, event.clientY);
    return caret ? { node: caret.offsetNode, offset: caret.offset } : null;
  }
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

function offsetAtPoint(source: HTMLElement, event: MouseEvent): number | null {
  const caret = caretAtPoint(event);
  if (!caret || !source.contains(caret.node)) return null;
  const before = document.createRange();
  before.selectNodeContents(source);
  before.setEnd(caret.node, caret.offset);
  return before.toString().length;
}

function selectOnClick(source: HTMLElement, onSelect: ((offset: number) => void) | undefined, start: () => number): void {
  source.tabIndex = 0;
  if (!onSelect) return;
  source.addEventListener("click", (event) => {
    const offset = offsetAtPoint(source, event);
    if (offset === null) return;
    const position = start() + offset;
    // The browser may collapse an old selection after dispatching the click
    window.setTimeout(() => {
      const selection = window.getSelection();
      if (source.isConnected && (!selection || selection.isCollapsed)) onSelect(position);
    }, 0);
  });
}

function locationControls(text: string, onSelect: (offset: number) => void): HTMLDetailsElement {
  const disclosure = element("details");
  disclosure.className = "source-location-controls";
  const form = element("form");
  form.setAttribute("role", "group");
  form.setAttribute("aria-label", "Find evidence at source location");
  const line = element("input");
  const column = element("input");
  for (const input of [line, column]) {
    input.type = "number";
    input.min = "1";
    input.step = "1";
    input.value = "1";
    input.required = true;
  }
  const lineLabel = element("label", "Line");
  const columnLabel = element("label", "Column");
  lineLabel.append(line);
  columnLabel.append(column);
  const submit = element("button", "Find evidence");
  submit.type = "submit";
  const status = element("p");
  status.setAttribute("role", "status");
  form.append(lineLabel, columnLabel, submit, element("p", "Lines and character columns start at 1."), status);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    let start = 0;
    // Source offsets are UTF-16, while the visible column counts whole characters
    for (let current = 1; current < line.valueAsNumber; current++) {
      const next = text.indexOf("\n", start);
      if (next < 0) { status.textContent = "Choose an existing line and column."; return; }
      start = next + 1;
    }
    const next = text.indexOf("\n", start);
    const end = next < 0 ? text.length : next;
    const characters = [...text.slice(start, end).replace(/\r$/, "")];
    if (column.valueAsNumber > characters.length) { status.textContent = "Choose an existing line and column."; return; }
    status.textContent = "";
    onSelect(start + characters.slice(0, column.valueAsNumber - 1).join("").length);
  });
  disclosure.append(element("summary", "Find evidence by location"), form);
  return disclosure;
}

function surroundingLines(text: string, offset: number): { start: number; end: number } {
  // Keep up to two neighboring lines on each side of the selection
  let start = offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
  for (let line = 0; line < 2 && start > 0; line++) {
    // lastIndexOf clamps negative positions to zero
    start = start === 1 ? 0 : text.lastIndexOf("\n", start - 2) + 1;
  }
  let end = offset;
  for (let line = 0; line < 3 && end < text.length; line++) {
    const next = text.indexOf("\n", end);
    end = next < 0 ? text.length : next + 1;
  }
  return { start, end };
}

function excerptBounds(text: string, offset: number): { start: number; end: number; clipped: boolean } {
  const lines = surroundingLines(text, offset);
  // Keep long lines bounded while leaving room around the selection
  let start = Math.max(lines.start, offset - 512);
  let end = Math.min(lines.end, start + 1024);
  // Keep both excerpt edges between whole Unicode characters
  if (splitsUnicodeCharacter(text, start)) start++;
  if (splitsUnicodeCharacter(text, end)) end--;
  return { start, end, clipped: start !== lines.start || end !== lines.end };
}

function highlight(source: HTMLElement, text: string, range: Readonly<SourceRange>, start: number, end: number): HTMLElement {
  const from = Math.max(start, range.start);
  const to = Math.min(end, range.end);
  const mark = element("mark", text.slice(from, to));
  const lineStart = range.start === 0 ? 0 : text.lastIndexOf("\n", range.start - 1) + 1;
  const newline = text.indexOf("\n", range.start);
  const lineEnd = newline < 0 ? text.length : newline;
  // Text nodes preserve offsets without interpreting source as markup
  if (range.end <= lineEnd) {
    const first = Math.max(start, lineStart), last = Math.min(end, lineEnd);
    const line = element("span"); line.className = "source-selected-line";
    line.append(document.createTextNode(text.slice(first, from)), mark, document.createTextNode(text.slice(to, last)));
    source.replaceChildren(document.createTextNode(text.slice(start, first)), line, document.createTextNode(text.slice(last, end)));
  } else source.replaceChildren(document.createTextNode(text.slice(start, from)), mark, document.createTextNode(text.slice(to, end)));
  return mark;
}

function highlightPoint(mark: HTMLElement, offset: number): DOMRect | null {
  // Colored spans can split the selected text into several nodes
  const walker = document.createTreeWalker(mark, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const length = node.textContent?.length ?? 0;
    if (offset <= length) {
      const range = document.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      return range.getBoundingClientRect();
    }
    offset -= length;
  }
  return null;
}

function updateGutter(gutter: HTMLElement, text: string, bounds: { start: number; end: number }, range: Readonly<SourceRange>): void {
  // Derive the first visible line from the validated location, even when clipped
  const countLines = (value: string) => (value.match(/\n/g) ?? []).length;
  const first = bounds.start <= range.start ? range.startLine - countLines(text.slice(bounds.start, range.start))
    : range.startLine + countLines(text.slice(range.start, bounds.start));
  const shown = text.slice(bounds.start, bounds.end);
  const count = Math.max(1, countLines(shown) + (shown.endsWith("\n") ? 0 : 1));
  const endLine = range.end > range.start && text[range.end - 1] === "\n" ? range.endLine - 1 : range.endLine;
  const lines = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const number = first + i;
    const line = element("span", String(number));
    line.toggleAttribute("data-selected", number >= range.startLine && number <= Math.max(range.startLine, endLine));
    lines.append(line);
  }
  gutter.replaceChildren(lines);
}

function scrollToHighlight(source: HTMLElement, mark: HTMLElement, offset: number): void {
  const markRect = highlightPoint(mark, offset);
  if (!markRect) return;
  const sourceRect = source.getBoundingClientRect();
  source.scrollTop += markRect.top - sourceRect.top - source.clientHeight / 3;
  source.scrollLeft += markRect.left - sourceRect.left - source.clientWidth / 2;
}

function keepInView(container: HTMLElement, mark: HTMLElement, offset: number): void {
  const markRect = highlightPoint(mark, offset);
  if (!markRect || !container.clientHeight) return;
  const bounds = container.getBoundingClientRect();
  if (markRect.top < bounds.top) container.scrollTop -= bounds.top - markRect.top + 8;
  else if (markRect.bottom > bounds.bottom) container.scrollTop += markRect.bottom - bounds.bottom + 8;
}

function revealInDock(host: HTMLElement, source: HTMLElement, mark: HTMLElement, offset: number): void {
  scrollToHighlight(source, mark, offset);
  // The source itself and its surrounding inspector can both scroll
  keepInView(host, mark, offset);
  const recordedHost = host.closest<HTMLElement>(".recorded-source-host");
  if (recordedHost) keepInView(recordedHost, mark, offset);
}

function scrollWhenVisible(source: HTMLElement, mark: HTMLElement, offset: number): ResizeObserver | null {
  if (source.clientWidth && source.clientHeight) { scrollToHighlight(source, mark, offset); return null; }
  // A hidden tab has no layout until it becomes visible
  const observer = new ResizeObserver(() => {
    if (!source.isConnected || !mark.isConnected) observer.disconnect();
    else if (source.clientWidth && source.clientHeight) { scrollToHighlight(source, mark, offset); observer.disconnect(); }
  });
  observer.observe(source);
  return observer;
}

function describeClipping(note: HTMLElement, clipped: boolean, selectionContinues: boolean): void {
  note.textContent = selectionContinues ? "Selection continues beyond excerpt." : "Excerpt clipped to fit.";
  note.hidden = !clipped && !selectionContinues;
}

export function createSourceContext(
  text: string, label = "Original source", onSelect?: (offset: number) => void, excerptLabel = "Selected source excerpt",
): SourceContextView {
  const host = element("div");
  host.className = "source-context";
  const excerpt = element("section");
  excerpt.className = "source-excerpt";
  excerpt.hidden = true;
  const excerptHeading = element("div");
  excerptHeading.className = "source-excerpt-heading";
  const excerptLocation = element("span");
  const preview = element("pre");
  preview.setAttribute("aria-label", excerptLabel);
  const excerptCopy = copyControl("excerpt", () => preview.textContent ?? "", preview);
  excerptHeading.append(element("span", excerptLabel), excerptLocation, excerptCopy.host);
  const previewBody = element("div"); previewBody.className = "source-excerpt-body";
  const gutter = element("div"); gutter.className = "source-gutter"; gutter.setAttribute("aria-hidden", "true");
  previewBody.append(gutter, preview);
  const clipped = element("p", "Excerpt clipped to fit.");
  clipped.className = "source-excerpt-note";
  clipped.hidden = true;
  excerpt.append(excerptHeading, previewBody, clipped);

  let previewStart = 0;
  let selected: { mark: HTMLElement; offset: number } | null = null;
  let pendingScroll: ResizeObserver | null = null;
  let pendingFull: { range: SourceRange; point: number } | null = null;
  const syncFull = () => {
    if (!pendingFull) return;
    const { range, point } = pendingFull;
    pendingFull = null;
    selected = { mark: highlight(source, text, range, 0, text.length), offset: point - range.start };
  };
  const revealFull = () => {
    if (!pane.open && !dialog.open) return;
    syncFull();
    if (!selected) return;
    if (dialog.open) scrollToHighlight(source, selected.mark, selected.offset);
    else revealInDock(host, source, selected.mark, selected.offset);
  };
  const { source, pane, dialog, location, expand } = createSourceReader(text, label, syncFull, revealFull);
  excerptHeading.append(expand);
  // Excerpt clicks use the same canonical offsets as the full source
  selectOnClick(source, onSelect, () => 0);
  selectOnClick(preview, onSelect, () => previewStart);
  host.append(excerpt, pane, dialog);
  if (onSelect) host.append(locationControls(text, onSelect));

  const show: ShowSource = (range, anchor = range.start, compilerPoint = false) => {
    if (range.start < 0 || range.start > range.end || range.end > text.length) return;
    const point = Math.max(range.start, Math.min(anchor, range.end));
    const bounds = excerptBounds(text, point);
    excerptCopy.clear();
    previewStart = bounds.start;
    const previewMark = highlight(preview, text, range, bounds.start, bounds.end);
    colorExcerpt(preview);
    updateGutter(gutter, text, bounds, range);
    excerptLocation.textContent = `Line ${range.startLine}${compilerPoint ? " · location context" : ""}`;
    describeClipping(clipped, bounds.clipped, range.start < bounds.start || range.end > bounds.end);
    excerpt.hidden = false;
    pendingScroll?.disconnect();
    const previewOffset = Math.max(0, Math.min(point, bounds.end) - Math.max(bounds.start, range.start));
    pendingScroll = scrollWhenVisible(previewBody, previewMark, previewOffset);
    location.textContent = `Line ${range.startLine}${compilerPoint ? " · location context" : ""}`;
    pendingFull = { range, point };
    selected = null;
    revealFull();
  };
  const reveal: ShowSource = (range, anchor, compilerPoint) => { pane.open = true; show(range, anchor, compilerPoint); };
  const clear = () => {
    if (dialog.open) dialog.close();
    pendingScroll?.disconnect();
    pendingScroll = null;
    pendingFull = null;
    excerptCopy.clear();
    source.replaceChildren(document.createTextNode(text));
    selected = null;
    // An empty selection cannot keep an earlier excerpt visible
    preview.replaceChildren();
    gutter.replaceChildren();
    excerpt.hidden = true;
    clipped.hidden = true;
    excerptLocation.textContent = "";
    location.textContent = "";
  };
  return { host, pane, show, reveal, clear };
}
