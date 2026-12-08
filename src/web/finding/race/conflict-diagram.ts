// Renders a calm, connected horizontal data-race diagram
// Stacks both racing thread boxes on the left with pixel-accurate Bezier wires
// converging into the shared memory box on the far right

import { boundedText, element, formatHexAddress, svgElement } from "../../display";

export interface RaceAccessVisual {
  readonly index: number;
  readonly shortThread: string;
  readonly tid: string;
  readonly threadClass: string;
  readonly language: "c" | "rust" | null;
  readonly isWrite: boolean;
  readonly value: string | null;
  readonly widthBytes: number | null;
  readonly startAddress: bigint | null;
  readonly endAddress: bigint | null;
  readonly callChain: string;
  readonly lineFull: string;
  readonly excerpt: string;
  readonly atomicity: string;
  readonly lockSummary: string;
}

interface RaceConflictDiagramInput {
  readonly accesses: readonly RaceAccessVisual[];
  readonly overlap: { readonly start: bigint; readonly end: bigint } | null;
  readonly storageLabel: string;
  readonly onSelect: (index: number) => void;
  readonly onFollowAddress?: () => void;
}

interface RaceConflictDiagramHandle {
  readonly figure: HTMLElement;
  readonly setActive: (index: number | null) => void;
  readonly dispose: () => void;
}

let raceDiagramCounter = 0;

function formatAccessSummary(access: RaceAccessVisual): string {
  const verb = access.isWrite ? "Write" : "Read";
  if (access.value !== null) return `${verb} ${boundedText(access.value, 16)}`;
  return access.widthBytes ? `${verb} (${access.widthBytes}B)` : verb;
}

function buildByteOverlapSvg(
  accesses: readonly RaceAccessVisual[],
  minAddr: bigint,
  maxEnd: bigint,
  overlap: { readonly start: bigint; readonly end: bigint } | null,
  prefix: string,
): SVGSVGElement {
  const spanBig = maxEnd - minAddr;
  const width = 240;
  const height = 52;
  const gridX = 22;
  const gridY = 5;
  const gridW = width - gridX - 4;
  const trackH = 10;
  const rowGap = 4;
  const tracksBottom = gridY + trackH * 2 + rowGap;
  const hatchId = `${prefix}-byte-hatch`;

  const svg = svgElement("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "race-byte-svg",
    role: "img",
    "aria-label": overlap
      ? `${overlap.end - overlap.start} overlapping memory bytes`
      : "Recorded memory byte range",
  });

  const defs = svgElement("defs");
  const pattern = svgElement("pattern", {
    id: hatchId, width: 7, height: 7, patternUnits: "userSpaceOnUse", patternTransform: "rotate(35)",
  });
  pattern.append(
    svgElement("rect", { x: 0, y: 0, width: 7, height: 7, class: "race-hatch-bg" }),
    svgElement("line", { x1: 0, y1: 0, x2: 0, y2: 7, class: "race-hatch-stripe" }),
  );
  defs.append(pattern);
  svg.append(defs);

  const span = Number(spanBig);
  const toX = (addr: bigint) => gridX + (Number(addr - minAddr) / span) * gridW;

  if (spanBig <= 16n) {
    const cellW = gridW / span;
    for (let i = 0; i < span; i++) {
      const byteAddr = minAddr + BigInt(i);
      const inOverlap = overlap !== null && byteAddr >= overlap.start && byteAddr < overlap.end;
      const cx = gridX + i * cellW;
      svg.append(svgElement("rect", {
        x: cx.toFixed(1), y: gridY - 2, width: cellW.toFixed(1), height: tracksBottom - gridY + 4,
        class: inOverlap ? "race-byte-cell race-byte-cell-conflict" : "race-byte-cell",
        ...(inOverlap ? { fill: `url(#${hatchId})` } : {}),
      }));
      if (span <= 8 || i % 2 === 0 || i === span - 1) {
        const offset = svgElement("text", {
          x: (cx + cellW / 2).toFixed(1), y: tracksBottom + 15, "text-anchor": "middle",
          class: inOverlap ? "race-byte-offset race-byte-offset-conflict" : "race-byte-offset",
        });
        offset.textContent = `+${i}`;
        svg.append(offset);
      }
    }
  } else {
    svg.append(svgElement("rect", {
      x: gridX, y: gridY - 2, width: gridW, height: tracksBottom - gridY + 4, rx: 3, class: "race-byte-cell",
    }));
    if (overlap) {
      const ox = toX(overlap.start);
      svg.append(svgElement("rect", {
        x: ox.toFixed(1), y: gridY - 2, width: Math.max(6, toX(overlap.end) - ox).toFixed(1),
        height: tracksBottom - gridY + 4, class: "race-byte-cell race-byte-cell-conflict", fill: `url(#${hatchId})`,
      }));
    }
    const leftTick = svgElement("text", { x: gridX, y: tracksBottom + 15, class: "race-byte-offset" });
    leftTick.textContent = "+0";
    const rightTick = svgElement("text", {
      x: gridX + gridW, y: tracksBottom + 15, "text-anchor": "end", class: "race-byte-offset",
    });
    rightTick.textContent = `+${span - 1}`;
    svg.append(leftTick, rightTick);
  }

  const pad = spanBig <= 16n ? 2 : 0;
  accesses.slice(0, 2).forEach((item, idx) => {
    const rowY = gridY + idx * (trackH + rowGap);
    const group = svgElement("g", { class: item.threadClass });
    const label = svgElement("text", { x: 2, y: rowY + 8.5, class: "race-byte-row-label" });
    label.textContent = item.shortThread;
    group.append(label);
    if (item.startAddress !== null && item.endAddress !== null) {
      const sx = toX(item.startAddress) + pad;
      const sw = Math.max(pad ? 4 : 6, toX(item.endAddress) - toX(item.startAddress) - pad * 2);
      group.append(svgElement("rect", {
        x: sx.toFixed(1), y: rowY + 1, width: sw.toFixed(1), height: trackH - 2, rx: 2, class: "race-access-strip",
      }));
    }
    svg.append(group);
  });
  return svg;
}

export function createRaceConflictDiagram(input: RaceConflictDiagramInput): RaceConflictDiagramHandle {
  const prefix = `wl-race-${++raceDiagramCounter}`;
  const figure = element("figure");
  figure.className = "race-conflict-diagram";

  const stage = element("div");
  stage.className = "race-flow-stage";

  // Left column: two stacked, clickable thread boxes (zero duplicate cards below!)
  const threadsCol = element("div");
  threadsCol.className = "race-flow-threads";

  const threadBoxes: HTMLElement[] = [];
  const threadButtons: HTMLButtonElement[] = [];

  for (const access of input.accesses) {
    const box = element("article");
    box.className = `race-thread-node race-thread-box ${access.threadClass}`;
    box.dataset["raceSide"] = String(access.index);

    const btn = element("button") as HTMLButtonElement;
    btn.type = "button";
    btn.className = "race-op-button race-thread-btn";
    btn.addEventListener("click", () => input.onSelect(access.index));

    // Left colored thread identity block (just like WitnessLane's native event flow!)
    const identity = element("div");
    identity.className = "race-thread-identity";
    const idTop = element("span");
    idTop.className = "race-actor-top";
    idTop.append(element("strong", access.shortThread));
    if (access.language) {
      const lang = element("span", access.language === "c" ? "C" : "Rust");
      lang.className = `race-chip race-chip-lang-${access.language}`;
      idTop.append(lang);
    }
    identity.append(idTop, element("small", `Thread ${access.tid}`));

    // Right operation body: operation chip + source line + code excerpt + calm metadata
    const body = element("div");
    body.className = "race-thread-body";

    const topRow = element("div");
    topRow.className = "race-op-top";
    const opBadge = element("span", `${access.isWrite ? "WRITE" : "READ"}${access.value !== null ? ` ${boundedText(access.value, 14)}` : access.widthBytes ? ` · ${access.widthBytes}B` : ""}`);
    opBadge.className = access.isWrite ? "race-chip race-chip-write" : "race-chip race-chip-read";
    const fnLabel = element("span", access.callChain);
    fnLabel.className = "race-op-call";
    const lineLabel = element("small", access.lineFull);
    topRow.append(opBadge, fnLabel, lineLabel);

    body.append(topRow);
    if (access.excerpt) {
      const code = element("code", access.excerpt);
      code.title = access.excerpt;
      body.append(code);
    }

    const meta = element("div");
    meta.className = "race-op-meta";
    const detailsText = [
      access.widthBytes ? `${access.widthBytes}B` : null,
      access.atomicity,
      access.lockSummary,
    ].filter(Boolean).join(" · ");
    meta.append(element("span", detailsText));
    body.append(meta);

    btn.append(identity, body);
    box.append(btn);
    threadsCol.append(box);
    threadBoxes.push(box);
    threadButtons.push(btn);
  }

  // Far-right Shared Memory Box (clean, calm, matching the Event Flow object card)
  const memoryCard = element("aside");
  memoryCard.className = "race-memory-hub race-memory-card";
  memoryCard.setAttribute("aria-label", "Shared memory conflict details");

  const memHead = element("div");
  memHead.className = "race-memory-head";
  memHead.append(element("strong", input.storageLabel));
  if (input.overlap) {
    const overlapBytes = input.overlap.end - input.overlap.start;
    const badge = element("span", `${overlapBytes}B overlap`);
    badge.className = "race-chip race-chip-write";
    memHead.append(badge);
  }

  let minAddr: bigint | null = null;
  let maxEnd: bigint | null = null;
  for (const item of input.accesses) {
    if (item.startAddress === null || item.endAddress === null || item.endAddress <= item.startAddress) continue;
    if (minAddr === null || item.startAddress < minAddr) minAddr = item.startAddress;
    if (maxEnd === null || item.endAddress > maxEnd) maxEnd = item.endAddress;
  }
  const addrCode = element("code", minAddr !== null ? formatHexAddress(minAddr) : "Address unavailable");
  addrCode.className = "race-memory-addr-code";

  const clashValues = element("div");
  clashValues.className = "race-clash-values";
  for (const access of input.accesses.slice(0, 2)) {
    const row = element("div");
    row.className = `race-clash-row ${access.threadClass}`;
    const who = element("span", access.shortThread);
    who.className = "race-clash-who";
    row.append(who, element("code", formatAccessSummary(access)));
    clashValues.append(row);
  }

  memoryCard.append(memHead, addrCode, clashValues);

  if (minAddr !== null && maxEnd !== null) {
    const byteWrap = element("div");
    byteWrap.className = "race-byte-map";
    byteWrap.append(buildByteOverlapSvg(input.accesses, minAddr, maxEnd, input.overlap, prefix));
    memoryCard.append(byteWrap);
  }

  if (input.onFollowAddress) {
    const followBtn = element("button", "Follow address") as HTMLButtonElement;
    followBtn.type = "button";
    followBtn.className = "race-follow-btn";
    followBtn.addEventListener("click", input.onFollowAddress);
    memoryCard.append(followBtn);
  }

  // Pixel-accurate SVG wire layer connecting both left thread boxes straight into the far-right memory card
  const wiresSvg = svgElement("svg", {
    class: "race-wires-svg",
    "aria-hidden": "true",
  });
  let activeSide: number | null = null;
  let hoveredSide: number | null = null;
  let rafId = 0;

  const drawWires = () => {
    wiresSvg.replaceChildren();
    if (typeof stage.getBoundingClientRect !== "function") return;
    const origin = stage.getBoundingClientRect();
    const target = memoryCard.getBoundingClientRect();
    if (origin.width <= 0 || target.width <= 0) return;

    const targetLeft = target.left - origin.left;
    const targetCenterY = target.top + target.height / 2 - origin.top;

    // Only draw horizontal wires when the memory box sits to the right of the thread boxes
    const firstBox = threadBoxes[0]?.getBoundingClientRect();
    if (!firstBox || targetLeft - (firstBox.right - origin.left) < 16) return;

    wiresSvg.setAttribute("viewBox", `0 0 ${origin.width.toFixed(1)} ${origin.height.toFixed(1)}`);

    threadBoxes.forEach((box, idx) => {
      const access = input.accesses[idx];
      if (!access) return;
      const rect = box.getBoundingClientRect();
      const x1 = rect.right - origin.left;
      const y1 = rect.top + rect.height / 2 - origin.top;
      const x2 = targetLeft - 2;
      const yOffset = threadBoxes.length > 1 ? (idx === 0 ? -12 : 12) : 0;
      const y2 = targetCenterY + yOffset;
      const midX = (x1 + x2) / 2;

      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${midX.toFixed(1)} ${y1.toFixed(1)}, ${midX.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const isHighlighted = activeSide === idx || hoveredSide === idx;
      const isDimmed = (activeSide !== null || hoveredSide !== null) && !isHighlighted;

      const group = svgElement("g", {
        class: `race-wire-group ${access.threadClass}${isHighlighted ? " race-wire-active" : ""}${isDimmed ? " race-wire-dim" : ""}`,
        "data-race-side": String(idx),
      });
      group.append(
        svgElement("path", { d, class: "race-wire-line" }),
        // Crisp arrowhead pointing straight into the shared memory box on the far right
        svgElement("path", {
          d: `M ${(x2 - 8).toFixed(1)} ${(y2 - 4.2).toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)} L ${(x2 - 8).toFixed(1)} ${(y2 + 4.2).toFixed(1)} Z`,
          class: "race-wire-arrow",
        }),
      );
      wiresSvg.append(group);
    });
  };

  const scheduleWires = () => {
    if (typeof requestAnimationFrame !== "function") return;
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(drawWires);
  };

  threadBoxes.forEach((box, idx) => {
    box.addEventListener("pointerenter", () => { hoveredSide = idx; drawWires(); });
    box.addEventListener("pointerleave", () => { if (hoveredSide === idx) { hoveredSide = null; drawWires(); } });
  });

  stage.append(threadsCol, memoryCard, wiresSvg);
  figure.append(stage);

  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver(() => {
      if (!stage.isConnected) { observer?.disconnect(); return; }
      scheduleWires();
    });
    observer.observe(stage);
    observer.observe(threadsCol);
    observer.observe(memoryCard);
  }
  scheduleWires();

  return {
    figure,
    setActive(index) {
      activeSide = index;
      threadBoxes.forEach((box, idx) => box.toggleAttribute("data-active", index === idx));
      threadButtons.forEach((btn, idx) => {
        if (index === idx) btn.setAttribute("aria-current", "step");
        else btn.removeAttribute("aria-current");
      });
      drawWires();
    },
    dispose() {
      if (typeof cancelAnimationFrame === "function" && rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      observer?.disconnect();
      observer = null;
    },
  };
}
