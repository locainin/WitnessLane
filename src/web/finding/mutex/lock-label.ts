// Extracts readable lock names and thread metadata for mutex finding visuals
// Falls back to recorded lock IDs when source excerpts omit an identifier

import type { ValidatedTrace } from "../../../core/trace";
import { traceIndex } from "../../../core/trace/indexing";
import { isWrappedSite } from "../../../core/trace/site-id";
import { svgElement } from "../../display";
import { siteExcerpt } from "../../source/excerpt";
import { threadToken } from "../../visual-encoding";

const RUST_LOCK_PATTERN = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:try_)?lock\s*\(/;
const C_LOCK_PATTERN = /\bpthread_mutex_(?:init|lock|trylock|timedlock|unlock|destroy)\s*\(\s*(?:\([^)]*\)\s*)?&?\s*([A-Za-z_][A-Za-z0-9_]*(?:(?:\.|->)[A-Za-z_][A-Za-z0-9_]*)*)/;

const MODE_LABELS: Record<string, string> = {
  "rust-std-mutex": "Rust Mutex",
  "pthread-default": "pthread mutex",
  "pthread-normal": "pthread normal",
  "pthread-errorcheck": "pthread errorcheck",
  "pthread-recursive": "pthread recursive",
  "thread-join": "Thread join",
};

export function extractLockName(trace: ValidatedTrace, siteIds: readonly string[], lockId: string, mode?: string): string {
  if (mode === "thread-join" || lockId === "0") return "Thread join";
  const sites = traceIndex(trace).sitesById;
  for (const id of siteIds) {
    const site = sites.get(id);
    if (!site || isWrappedSite(site.id)) continue;
    const excerpt = siteExcerpt(trace.bundle, site);
    const rust = RUST_LOCK_PATTERN.exec(excerpt);
    if (rust?.[1]) return rust[1];
    const cLock = C_LOCK_PATTERN.exec(excerpt);
    if (cLock?.[1]) return cLock[1];
  }
  return `Lock #${lockId}`;
}

export function formatLockMode(mode: string): string {
  return MODE_LABELS[mode] ?? mode;
}

export { formatHexAddress } from "../../display";

export function siteLineLabel(trace: ValidatedTrace, siteId: string): { short: string; full: string; excerpt: string; available: boolean } {
  const site = traceIndex(trace).sitesById.get(siteId);
  if (!site) return { short: "line ?", full: "Source unavailable", excerpt: "", available: false };
  if (isWrappedSite(site.id)) {
    return { short: "runtime", full: `Runtime interposition (${site.label})`, excerpt: "", available: false };
  }
  const source = site.original ?? site;
  const line = source.range.startLine;
  return {
    short: `L${line}`,
    full: `${site.original ? "Original" : "Recorded"} line ${line}`,
    excerpt: siteExcerpt(trace.bundle, site),
    available: true,
  };
}

export function uniqueThreadMap(trace: ValidatedTrace): ReadonlyMap<string, string | null> {
  const threads = new Map<string, string | null>();
  // Reused native IDs cannot identify one recorded thread color
  for (const thread of trace.bundle.threads) {
    threads.set(thread.nativeId, threads.has(thread.nativeId) ? null : thread.id);
  }
  return threads;
}

export function threadClassForNativeId(trace: ValidatedTrace, threads: ReadonlyMap<string, string | null>, tid: string | number): string {
  const threadId = threads.get(String(tid));
  return threadId ? threadToken(trace, threadId).className : "thread-unknown";
}

function bindSvgActivation(node: SVGElement, label: string, activate: () => void): void {
  node.setAttribute("role", "button");
  node.setAttribute("tabindex", "0");
  node.setAttribute("aria-label", label);
  node.classList.add("mutex-svg-interactive");
  node.addEventListener("click", activate);
  node.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate();
    }
  });
}

function appendPadlockGlyph(parent: SVGElement, x: number, y: number): void {
  const icon = svgElement("g", { transform: `translate(${x}, ${y})`, "aria-hidden": "true", class: "mutex-padlock" });
  icon.append(
    svgElement("path", { d: "M 3 7 V 4.8 A 3.5 3.5 0 0 1 10 4.8 V 7", fill: "none", "stroke-width": 1.6, "stroke-linecap": "round" }),
    svgElement("rect", { x: 1.5, y: 7, width: 10, height: 8, rx: 2, "stroke-width": 1.4 }),
  );
  parent.append(icon);
}

export function appendArrowMarkers(svg: SVGSVGElement, markers: readonly (readonly [id: string, cls: string])[]): void {
  const defs = svgElement("defs");
  for (const [id, cls] of markers) {
    const marker = svgElement("marker", {
      id, viewBox: "0 0 10 10", refX: 8.5, refY: 5, markerWidth: 11, markerHeight: 11,
      markerUnits: "userSpaceOnUse", orient: "auto",
    });
    marker.append(svgElement("path", { d: "M 0 1.2 L 9.2 5 L 0 8.8 Z", class: cls }));
    defs.append(marker);
  }
  svg.append(defs);
}

export function clipPointToRect(cx: number, cy: number, halfW: number, halfH: number, targetX: number, targetY: number, pad = 6): { x: number; y: number } {
  const dx = targetX - cx;
  const dy = targetY - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scaleX = dx === 0 ? Infinity : (halfW + pad) / Math.abs(dx);
  const scaleY = dy === 0 ? Infinity : (halfH + pad) / Math.abs(dy);
  const t = Math.min(scaleX, scaleY);
  return { x: cx + dx * t, y: cy + dy * t };
}

let mutexClipCounter = 0;

export function drawMutexNodeBox(
  parent: SVGElement,
  options: {
    readonly cx: number;
    readonly cy: number;
    readonly halfW: number;
    readonly halfH: number;
    readonly cls: string;
    readonly attrs?: Record<string, string | number>;
    readonly rx: number;
    readonly decoration: "bar" | "padlock" | "none";
    readonly title: string;
    readonly subtitle: string;
    readonly tooltip: string;
    readonly ariaLabel: string;
    readonly onSelect: () => void;
  },
): SVGElement {
  const group = svgElement("g", { class: `mutex-node ${options.cls}`, ...options.attrs });
  const x = options.cx - options.halfW;
  const y = options.cy - options.halfH;
  const width = options.halfW * 2;
  const height = options.halfH * 2;
  group.append(svgElement("rect", {
    x: x.toFixed(1), y: y.toFixed(1), width, height, rx: options.rx, class: "mutex-node-bg",
  }));
  if (options.decoration === "padlock") appendPadlockGlyph(group, x + 11, options.cy - 8);
  else if (options.decoration === "bar") {
    group.append(svgElement("rect", { x: x.toFixed(1), y: y.toFixed(1), width: 6, height, rx: 3, class: "mutex-thread-bar" }));
  }
  const textX = options.decoration === "padlock" ? x + 30 : x + 16;
  const clipId = `wl-mutex-clip-${++mutexClipCounter}`;
  const clip = svgElement("clipPath", { id: clipId });
  clip.append(svgElement("rect", {
    x: (textX - 2).toFixed(1), y: (y + 2).toFixed(1),
    width: Math.max(0, x + width - textX - 6).toFixed(1), height: Math.max(0, height - 4),
  }));
  const textGroup = svgElement("g", { "clip-path": `url(#${clipId})` });
  const heading = svgElement("text", { x: textX.toFixed(1), y: (options.cy - 4).toFixed(1), class: "mutex-node-title" });
  heading.textContent = options.title;
  const sub = svgElement("text", { x: textX.toFixed(1), y: (options.cy + 14).toFixed(1), class: "mutex-node-sub" });
  sub.textContent = options.subtitle;
  textGroup.append(heading, sub);
  const tip = svgElement("title");
  tip.textContent = options.tooltip;
  group.append(tip, clip, textGroup);
  bindSvgActivation(group, options.ariaLabel, options.onSelect);
  parent.append(group);
  return group;
}

export function drawMutexCurveEdge(
  edgeLayer: SVGElement,
  labelLayer: SVGElement,
  options: {
    readonly x1: number;
    readonly y1: number;
    readonly cx: number;
    readonly cy: number;
    readonly x2: number;
    readonly y2: number;
    readonly kind: "wait" | "hold" | "error";
    readonly markerId: string;
    readonly label: string;
    readonly minPillWidth?: number;
    readonly ariaLabel: string;
    readonly edgeKey: string;
    readonly onSelect: () => void;
  },
): { readonly line: SVGElement; readonly label: SVGElement } {
  const lineGroup = svgElement("g", {
    class: `mutex-edge mutex-edge-${options.kind} mutex-svg-interactive`,
    "data-edge-key": options.edgeKey,
  });
  const d = `M ${options.x1.toFixed(1)} ${options.y1.toFixed(1)} Q ${options.cx.toFixed(1)} ${options.cy.toFixed(1)} ${options.x2.toFixed(1)} ${options.y2.toFixed(1)}`;
  // Wide invisible hit path makes narrow arrows easy to click
  lineGroup.append(
    svgElement("path", { d, class: "mutex-edge-hit" }),
    svgElement("path", { d, class: "mutex-edge-line", "marker-end": `url(#${options.markerId})` }),
  );
  lineGroup.addEventListener("click", options.onSelect);
  edgeLayer.append(lineGroup);

  const labelGroup = svgElement("g", { class: `mutex-edge mutex-edge-${options.kind}`, "data-edge-key": options.edgeKey });
  const midX = 0.25 * options.x1 + 0.5 * options.cx + 0.25 * options.x2;
  const midY = 0.25 * options.y1 + 0.5 * options.cy + 0.25 * options.y2;
  const pillW = Math.max(options.minPillWidth ?? 76, options.label.length * 6.4 + 18);
  const pillH = 22;
  labelGroup.append(svgElement("rect", {
    x: (midX - pillW / 2).toFixed(1),
    y: (midY - pillH / 2).toFixed(1),
    width: pillW.toFixed(1),
    height: pillH,
    rx: 11,
    class: "mutex-edge-pill",
  }));
  const text = svgElement("text", {
    x: midX.toFixed(1), y: (midY + 4).toFixed(1), "text-anchor": "middle", class: "mutex-edge-label",
  });
  text.textContent = options.label;
  labelGroup.append(text);
  bindSvgActivation(labelGroup, options.ariaLabel, options.onSelect);
  labelLayer.append(labelGroup);
  return { line: lineGroup, label: labelGroup };
}
