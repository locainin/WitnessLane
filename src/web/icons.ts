// Keep controls legible in both themes and in the self-contained viewer
import { svgElement } from "./display";

const paths = {
  terminal: "m4 5 7 7-7 7m9-1h7",
  copy: "M9 9h11v12H9zM6 15H3V3h11v3",
  check: "m4 12 5 5L20 6",
  folder: "M3 18V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v2M3 19l2-8h17l-2 8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z",
  import: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  export: "M12 15V3m-5 5 5-5 5 5M4 15v5h16v-5",
  record: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm6 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  code: "m7 6-6 6 6 6m10-12 6 6-6 6M14 4l-4 16",
  replay: "M2 9a10 10 0 1 1 1 9M2 4v6h6m2-2 6 4-6 4Z",
  previous: "M5 5v14M19 5 8 12l11 7Z",
  next: "M19 5v14M5 5l11 7-11 7Z",
  play: "M7 4.5v15L20 12Z",
  pause: "M6 4h4v16H6zM14 4h4v16h-4z",
  finding: "M12 3 1 21h22ZM12 10v4m0 3v.1",
  split: "M3 4h18v16H3zM12 4v16",
  map: "M3 3h7v6H3zM14 15h7v6h-7zM6 9v9h8",
  lanes: "M2 6h4m5 0h11M2 12h12m5 0h3M2 18h6m5 0h9M6 4h5v4H6zm8 6h5v4h-5zm-6 6h5v4H8z",
  filter: "M3 5h18l-7 8v5l-4 2v-7Z",
  back: "M20 12H4m7-7-7 7 7 7",
  expand: "M14 4h6v6M20 4l-7 7M4 14v6h6M4 20l7-7",
  fit: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  reset: "M3 10a9 9 0 1 1 1 7M3 4v6h6",
  jump: "M4 5v10h15m-6-6 6 6-6 6",
} as const;

export function icon(name: keyof typeof paths): SVGSVGElement {
  // Labels stay on the control so assistive technology only announces them once
  const svg = svgElement("svg", { class: `icon icon-${name}`, viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" });
  svg.append(svgElement("path", { d: paths[name] }));
  return svg;
}
