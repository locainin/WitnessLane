// Draws a detector-reported race and overlapping bytes
// Displays reported accesses with their source links
// Keeps report positions separate from native event positions

import type { AddressSpan } from "../../../core/replay/evidence-query";
import type { DetectorAccess, DetectorFrame } from "../../../core/recording/native";
import { appendDetectorAccessSource, detectorAccessLabels } from "./format";
import { element } from "../../display";

// Both tracks share an address axis; their vertical positions carry no timing information
export function raceDiagram(accesses: readonly DetectorAccess[], overlap: AddressSpan | null,
  sourceLink: (frame: DetectorFrame) => HTMLButtonElement): HTMLElement {
  const firstAccess = accesses[0];
  if (!firstAccess) throw new RangeError("Missing detector accesses");
  const sharedStart = overlap ? BigInt(overlap.start) : null;
  const sharedEnd = overlap ? BigInt(overlap.endExclusive) : null;
  let first = BigInt(firstAccess.address);
  let end = first + BigInt(firstAccess.size);
  for (const access of accesses) {
    const start = BigInt(access.address);
    const limit = start + BigInt(access.size);
    if (first > start) first = start;
    if (end < limit) end = limit;
  }
  // Only small relative byte counts are converted to numbers for display
  const span = end > first ? Number(end - first) : 1;
  function bar(start: bigint, limit: bigint, className: string): HTMLElement {
    const node = element("span");
    node.className = className;
    node.style.left = (100 * Number(start - first) / span) + "%";
    node.style.width = (100 * Number(limit - start) / span) + "%";
    return node;
  }

  const figure = element("figure");
  figure.className = "race-diagram";
  figure.dataset["overlap"] = overlap ? "present" : "none";
  figure.setAttribute("aria-label", "Conflicting memory accesses");
  const bytes = sharedStart !== null && sharedEnd !== null ? sharedEnd - sharedStart : null;
  const title = element("figcaption", bytes === null ? "No common byte range" : bytes + (bytes === 1n ? " shared byte" : " shared bytes"));
  const axis = element("div");
  axis.className = "race-axis";
  axis.append(element("code", "0x" + first.toString(16)), element("code", "0x" + (end > first ? end - 1n : first).toString(16)));
  figure.append(title, axis);
  for (const item of accesses) {
    const row = element("section");
    row.className = "race-row";
    const label = detectorAccessLabels(item).summary;
    const track = element("div");
    track.className = "race-track";
    track.setAttribute("role", "img");
    track.setAttribute("aria-label", label + " at " + item.address + ", " + title.textContent);
    track.append(bar(BigInt(item.address), BigInt(item.address) + BigInt(item.size), "race-access-bar"));
    if (sharedStart !== null && sharedEnd !== null) track.append(bar(sharedStart, sharedEnd, "race-shared-bar"));
    row.append(element("h3", label), track);
    appendDetectorAccessSource(row, item, sourceLink);
    figure.append(row);
  }
  return figure;
}
