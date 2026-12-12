// A single scaled marker works for large allocations without one element per byte
import { element, formatHexAddress } from "../display";

export interface AllocationRange {
  base: bigint;
  size: bigint;
  attempt: bigint;
}

export function allocationRange({ base, size, attempt }: AllocationRange): HTMLElement {
  const offset = attempt - base;
  const figure = element("figure");
  figure.className = "allocation-range";
  figure.setAttribute("aria-label", "Allocation range");
  const caption = element("figcaption", "The release pointer was ");
  caption.append(element("strong", `${offset} ${offset === 1n ? "byte" : "bytes"} past the allocation base`), ` (${size} bytes).`);
  const scale = element("div");
  scale.className = "allocation-scale";
  scale.setAttribute("aria-hidden", "true");
  // Small blocks have one division per byte. Larger blocks use a continuous scale
  if (size <= 64n) scale.style.setProperty("--byte", `${100 / Number(size)}%`);
  scale.style.setProperty("--offset", `${Number(offset * 100000n / size) / 1000}%`);
  scale.append(element("b", `+${offset} B`));
  const addresses = element("div");
  addresses.className = "allocation-addresses";
  for (const [label, address] of [["Base", base], ["Release attempt", attempt], ["End (exclusive)", base + size]] as const) {
    const entry = element("span", label);
    entry.append(element("code", formatHexAddress(address)));
    addresses.append(entry);
  }
  const block = element("div");
  block.className = "allocation-block";
  block.append(scale, addresses);
  figure.append(caption, block);
  return figure;
}
