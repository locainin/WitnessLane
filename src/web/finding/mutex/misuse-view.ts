// Renders an interactive ownership and violation diagram for invalid mutex operations
// Highlights the mutex state, current owner, and offending thread with clickable source steps

import type { NativeFinding } from "../../../core/review/check-registry";
import type { ValidatedTrace } from "../../../core/trace";
import { boundedText, element, svgElement } from "../../display";
import { action } from "../../event-display";
import {
  appendArrowMarkers, clipPointToRect, drawMutexCurveEdge, drawMutexNodeBox, extractLockName, formatHexAddress,
  formatLockMode, siteLineLabel, threadClassForNativeId, uniqueThreadMap,
} from "./lock-label";

type MutexDetail = Extract<NonNullable<NativeFinding["detail"]>, { readonly kind: "mutex" }>;

interface LifecycleStep {
  readonly key: string;
  readonly label: string;
  readonly actor: string;
  readonly siteId: string;
  readonly sequence?: string;
  readonly kind: "create" | "hold" | "violation" | "release";
}

function violationBadge(detail: MutexDetail): { short: string; value: string; explanation: string } {
  switch (detail.subtype) {
    case "rejected-unlock":
      return {
        short: "UNLOCK · EPERM",
        value: `${detail.mode} · EPERM (1)`,
        explanation: detail.owner
          ? "Owner retained after EPERM. The rejected unlock did not release the mutex; owner depth is unavailable in this finding."
          : "The owner is unresolved in the retained evidence.",
      };
    case "rejected-relock":
      return {
        short: "RELOCK · EDEADLK",
        value: `${detail.mode} · result ${detail.statusCode}`,
        explanation: "The same thread attempted to re-lock a non-recursive mutex it already held.",
      };
    case "destroy-busy":
      return {
        short: "DESTROY · EBUSY",
        value: `${detail.mode} · result ${detail.statusCode}`,
        explanation: "Attempted to destroy a mutex while it was still locked.",
      };
    case "operation-after-destroy":
      return {
        short: "AFTER DESTROY",
        value: `${detail.mode} · result ${detail.statusCode}`,
        explanation: "Attempted a mutex operation after the mutex was destroyed.",
      };
    case "unowned-unlock-attempt":
      return {
        short: "UNOWNED UNLOCK",
        value: `${detail.mode} · No ownership at attempt`,
        explanation: "Attempted to unlock a mutex without holding ownership. The finding establishes the invalid attempt, not its native effect.",
      };
    default:
      return {
        short: `ERROR · ${detail.statusCode}`,
        value: `${detail.mode} · result ${detail.statusCode}`,
        explanation: "Recorded in the native mutex journal.",
      };
  }
}

let misuseSvgCounter = 0;

export function mutexMisuseFindingView(
  trace: ValidatedTrace,
  finding: NativeFinding,
  detail: MutexDetail,
  selectSite: (id: string) => void,
): HTMLElement {
  const threadIds = uniqueThreadMap(trace);
  const candidateSites = [detail.operationSite, detail.owner?.site, detail.creationSite, detail.ownerRelease?.site]
    .filter((id): id is string => Boolean(id));
  const lockName = extractLockName(trace, candidateSites, detail.instance);
  const modeLabel = formatLockMode(detail.mode);
  const address = formatHexAddress(detail.address);
  const badge = violationBadge(detail);
  const hasDistinctOwner = Boolean(detail.owner && detail.owner.tid !== detail.tid);

  const panel = element("section");
  panel.className = "mutex-finding-view mutex-misuse-view";
  panel.setAttribute("aria-label", finding.qualification
    ? "Invalid mutex operation diagnostic · process-unproved" : "Invalid mutex operation finding");

  const header = element("div");
  header.className = "mutex-finding-header";
  header.append(
    element("h2", `${finding.title}${finding.qualification ? " · process-unproved" : ""}`),
    Object.assign(element("span", `${badge.value} · ${address}`), { className: "mutex-finding-badge mutex-finding-badge-error" }),
  );
  panel.append(header);

  const steps: LifecycleStep[] = [
    { key: "create", label: "Mutex created", actor: "Mutex lifetime", siteId: detail.creationSite, kind: "create" },
  ];
  if (detail.owner) {
    steps.push({
      key: "hold", label: "Mutex acquired", actor: `Thread ${detail.owner.tid} (Owner)`,
      siteId: detail.owner.site, sequence: detail.owner.sequence, kind: "hold",
    });
  }
  steps.push({
    key: "violation",
    label: detail.subtype === "rejected-unlock" ? "Unlock attempt · rejected (EPERM)" : finding.title,
    actor: `Thread ${detail.tid}`,
    siteId: detail.operationSite,
    ...(detail.sequence !== undefined ? { sequence: detail.sequence } : {}),
    kind: "violation",
  });
  if (detail.ownerRelease) {
    steps.push({
      key: "release", label: "Owner release completed", actor: `Thread ${detail.ownerRelease.tid}`,
      siteId: detail.ownerRelease.site, sequence: detail.ownerRelease.sequence, kind: "release",
    });
  }

  const svgEdges = new Map<string, readonly SVGElement[]>();
  const stepButtons = new Map<string, HTMLButtonElement>();
  const activate = (key: string, siteId: string) => {
    for (const [edgeKey, nodes] of svgEdges) {
      for (const node of nodes) node.toggleAttribute("data-active", edgeKey === key);
    }
    for (const [btnKey, button] of stepButtons) {
      if (btnKey === key) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    }
    selectSite(siteId);
  };

  // Interactive ownership & violation SVG
  const figure = element("figure");
  figure.className = "mutex-cycle-diagram mutex-misuse-diagram";
  const prefix = `wl-misuse-${++misuseSvgCounter}`;
  const width = 680;
  const height = hasDistinctOwner ? 224 : detail.owner ? 192 : 138;
  const svg = svgElement("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "group",
    "aria-label": `${finding.title} on ${lockName} by Thread ${detail.tid}`,
  });
  appendArrowMarkers(svg, [[`${prefix}-hold`, "mutex-arrow-hold"], [`${prefix}-err`, "mutex-arrow-error"]]);

  const edgeLayer = svgElement("g");
  const nodeLayer = svgElement("g");
  const labelLayer = svgElement("g");
  svg.append(edgeLayer, nodeLayer, labelLayer);

  const drawBox = (
    cx: number, cy: number, halfW: number, halfH: number,
    cls: string, title: string, subtitle: string, padlock: boolean,
    ariaLabel: string, onSelect: () => void,
  ) => {
    drawMutexNodeBox(nodeLayer, {
      cx, cy, halfW, halfH, cls, rx: padlock ? 14 : 9, decoration: padlock ? "padlock" : "bar",
      title: boundedText(title, 20), subtitle: boundedText(subtitle, 30),
      tooltip: `${title} · ${subtitle}`, ariaLabel, onSelect,
    });
  };

  const drawArrow = (
    key: string, x1: number, y1: number, cx: number, cy: number, x2: number, y2: number,
    kind: "hold" | "error", label: string, ariaLabel: string, siteId: string,
  ) => {
    const edge = drawMutexCurveEdge(edgeLayer, labelLayer, {
      x1, y1, cx, cy, x2, y2, kind, markerId: `${prefix}-${kind === "hold" ? "hold" : "err"}`,
      label, minPillWidth: 92, ariaLabel, edgeKey: key, onSelect: () => activate(key, siteId),
    });
    svgEdges.set(key, [edge.line, edge.label]);
  };

  const opSite = siteLineLabel(trace, detail.operationSite);
  if (hasDistinctOwner && detail.owner) {
    const ownerPos = { x: 102, y: 112, halfW: 86, halfH: 30 };
    const mutexPos = { x: 340, y: 112, halfW: 92, halfH: 32 };
    const callerPos = { x: 578, y: 112, halfW: 86, halfH: 30 };
    const ownerSite = siteLineLabel(trace, detail.owner.site);
    const holdStart = clipPointToRect(ownerPos.x, ownerPos.y, ownerPos.halfW, ownerPos.halfH, mutexPos.x, mutexPos.y, 3);
    const holdEnd = clipPointToRect(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH, ownerPos.x, ownerPos.y, 7);
    drawArrow("hold", holdStart.x, holdStart.y, (holdStart.x + holdEnd.x) / 2, holdStart.y - 96, holdEnd.x, holdEnd.y,
      "hold", `HOLDS · ${ownerSite.short}`, `Owner Thread ${detail.owner.tid} acquired ${lockName} at ${ownerSite.full}`, detail.owner.site);

    const errStart = clipPointToRect(callerPos.x, callerPos.y, callerPos.halfW, callerPos.halfH, mutexPos.x, mutexPos.y, 3);
    const errEnd = clipPointToRect(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH, callerPos.x, callerPos.y, 7);
    drawArrow("violation", errStart.x, errStart.y, (errStart.x + errEnd.x) / 2, errStart.y + 96, errEnd.x, errEnd.y,
      "error", `${badge.short} · ${opSite.short}`, `Thread ${detail.tid} ${finding.title} at ${opSite.full}`, detail.operationSite);

    drawBox(ownerPos.x, ownerPos.y, ownerPos.halfW, ownerPos.halfH,
      `mutex-thread-node ${threadClassForNativeId(trace, threadIds, detail.owner.tid)}`,
      `Thread ${detail.owner.tid}`, "Current owner", false,
      `Inspect owner Thread ${detail.owner.tid}`, () => activate("hold", detail.owner!.site));
    drawBox(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH,
      "mutex-lock-node", lockName, `#${detail.instance} · ${modeLabel}`, true,
      `Inspect mutex ${lockName} creation`, () => activate("create", detail.creationSite));
    drawBox(callerPos.x, callerPos.y, callerPos.halfW, callerPos.halfH,
      `mutex-thread-node mutex-offender-node ${threadClassForNativeId(trace, threadIds, detail.tid)}`,
      `Thread ${detail.tid}`, "Invalid caller", false,
      `Inspect offending Thread ${detail.tid}`, () => activate("violation", detail.operationSite));
  } else if (detail.owner) {
    const threadPos = { x: 148, y: 96, halfW: 96, halfH: 30 };
    const mutexPos = { x: 532, y: 96, halfW: 96, halfH: 32 };
    const ownerSite = siteLineLabel(trace, detail.owner.site);
    const topStart = clipPointToRect(threadPos.x, threadPos.y, threadPos.halfW, threadPos.halfH, 340, 22, 4);
    const topEnd = clipPointToRect(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH, 340, 22, 8);
    drawArrow("hold", topStart.x, topStart.y, 340, 24, topEnd.x, topEnd.y,
      "hold", `HOLDS · ${ownerSite.short}`, `Acquired ${lockName} at ${ownerSite.full}`, detail.owner.site);

    const botStart = clipPointToRect(threadPos.x, threadPos.y, threadPos.halfW, threadPos.halfH, 340, 170, 4);
    const botEnd = clipPointToRect(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH, 340, 170, 8);
    drawArrow("violation", botStart.x, botStart.y, 340, 168, botEnd.x, botEnd.y,
      "error", `${badge.short} · ${opSite.short}`, `Thread ${detail.tid} ${finding.title} at ${opSite.full}`, detail.operationSite);

    drawBox(threadPos.x, threadPos.y, threadPos.halfW, threadPos.halfH,
      `mutex-thread-node ${threadClassForNativeId(trace, threadIds, detail.tid)}`,
      `Thread ${detail.tid}`, "Owner & caller", false,
      `Inspect Thread ${detail.tid}`, () => activate("violation", detail.operationSite));
    drawBox(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH,
      "mutex-lock-node", lockName, `#${detail.instance} · ${modeLabel}`, true,
      `Inspect mutex ${lockName} creation`, () => activate("create", detail.creationSite));
  } else {
    const threadPos = { x: 132, y: 68, halfW: 96, halfH: 30 };
    const mutexPos = { x: 534, y: 68, halfW: 116, halfH: 32 };
    const createdSite = siteLineLabel(trace, detail.creationSite);
    const start = clipPointToRect(threadPos.x, threadPos.y, threadPos.halfW, threadPos.halfH, mutexPos.x, mutexPos.y, 4);
    const end = clipPointToRect(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH, threadPos.x, threadPos.y, 9);
    drawArrow("violation", start.x, start.y, (start.x + end.x) / 2, start.y, end.x, end.y,
      "error", `${badge.short} · ${opSite.short}`, `Thread ${detail.tid} ${finding.title} at ${opSite.full}`, detail.operationSite);

    drawBox(threadPos.x, threadPos.y, threadPos.halfW, threadPos.halfH,
      `mutex-thread-node mutex-offender-node ${threadClassForNativeId(trace, threadIds, detail.tid)}`,
      `Thread ${detail.tid}`, "Invalid caller", false,
      `Inspect Thread ${detail.tid}`, () => activate("violation", detail.operationSite));
    drawBox(mutexPos.x, mutexPos.y, mutexPos.halfW, mutexPos.halfH,
      "mutex-lock-node", lockName, `#${detail.instance} · ${modeLabel} · ${createdSite.short}`, true,
      `Inspect mutex ${lockName} creation (${createdSite.full})`, () => activate("create", detail.creationSite));
  }

  const caption = element("figcaption", `${badge.explanation}`);
  caption.className = "mutex-misuse-caption";
  figure.append(svg, caption);
  panel.append(figure);

  // Lifecycle strip with clickable source steps
  const strip = element("div");
  strip.className = "mutex-lifecycle-strip";
  for (const step of steps) {
    const site = siteLineLabel(trace, step.siteId);
    const button = action("", () => activate(step.key, step.siteId));
    button.className = `mutex-step-card mutex-step-${step.kind}`;
    button.disabled = !site.available;
    const seq = step.sequence ? ` · seq ${step.sequence}` : "";
    button.setAttribute("aria-label", `${step.label} · ${step.actor} · ${site.full}${seq}`);
    const top = element("span");
    top.className = "mutex-op-top";
    top.append(element("strong", step.label), element("small", `${site.full}${seq}`));
    const actor = element("span", step.actor);
    actor.className = "mutex-step-actor";
    button.append(top, actor);
    if (site.excerpt) button.append(element("code", boundedText(site.excerpt, 72)));
    stepButtons.set(step.key, button);
    strip.append(button);
  }
  panel.append(strip);

  const note = element("p", [
    finding.qualification ? "Process coverage is unproved; this is a diagnostic." : "",
    `Mutex instance ${detail.instance} (${lockName}) at ${address} · ${modeLabel}.`,
    "Operations were retained in the native mutex journal.",
  ].filter(Boolean).join(" "));
  note.className = "mutex-finding-note";
  panel.append(note);

  for (const node of svgEdges.get("violation") ?? []) node.setAttribute("data-active", "true");
  stepButtons.get("violation")?.setAttribute("aria-current", "step");

  return panel;
}
