// Keep controls legible in both themes and in the self-contained viewer
import { svgElement } from "./display";

const paths = {
  terminal: "m4 5 7 7-7 7m9-1h7",
  copy: "M9 9h11v12H9zM6 15H3V3h11v3",
  check: "m4 12 5 5L20 6",
  folder: "M3 18V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v2M3 19l2-8h17l-2 8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z",
} as const;

export function icon(name: keyof typeof paths): SVGSVGElement {
  // Labels stay on the control so assistive technology only announces them once
  const svg = svgElement("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" });
  svg.append(svgElement("path", { d: paths[name] }));
  return svg;
}
