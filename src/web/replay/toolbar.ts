// Builds replay navigation, playback and cursor controls
// Leaves cursor and playback state with the replay workspace

import { icon } from "../icons";
import { element } from "../display";
import { action as button, navigationMenu } from "../event-display";
import { placeReplayOptions } from "./controls";
import { eventJump } from "./event-jump";
import type { FindingReview } from "./finding-review";

interface ToolbarActions {
  readonly step: (amount: number) => void;
  readonly togglePlay: () => void;
  readonly crossing: () => void;
  readonly nextMatching: () => void;
  readonly scheduleSeek: (position: number) => void;
  readonly flushSeek: () => void;
  readonly followChanged: () => void;
  readonly cadenceChanged: () => void;
}

function stepButton(name: "Previous" | "Next", step: () => void): HTMLButtonElement {
  const control = button("", step);
  control.setAttribute("aria-label", name);
  control.title = `${name} event`;
  control.append(icon(name === "Previous" ? "previous" : "next"));
  return control;
}

function checkbox(input: HTMLInputElement, text: string): HTMLLabelElement {
  input.type = "checkbox";
  input.checked = true;
  const label = element("label");
  label.append(input, text);
  return label;
}

export class ReplayToolbar {
  readonly host = element("div");
  readonly previous: HTMLButtonElement;
  readonly next: HTMLButtonElement;
  readonly play: HTMLButtonElement;
  readonly crossing: HTMLButtonElement;
  readonly nextMatching: HTMLButtonElement;
  readonly scrub = element("input");
  readonly follow = element("input");
  readonly pauseAtFinding = element("input");
  readonly speed = element("select");
  readonly position = element("span", "No recording open");
  private readonly jump: ReturnType<typeof eventJump>;
  readonly dispose: () => void;

  constructor(actions: ToolbarActions, findings: FindingReview, loop: HTMLElement) {
    this.previous = stepButton("Previous", () => actions.step(-1));
    this.next = stepButton("Next", () => actions.step(1));
    this.play = button("", actions.togglePlay);
    this.setPlaying(false);
    this.crossing = button("Next crossing", actions.crossing);
    this.nextMatching = button("Next matching", actions.nextMatching);

    const { host, speed, scrub, position, follow } = this;
    host.className = "replay-controls";
    const transport = element("div");
    transport.className = "transport";
    transport.setAttribute("role", "group");
    transport.setAttribute("aria-label", "Playback");
    transport.append(this.previous, this.play, this.next);

    speed.setAttribute("aria-label", "Replay cadence");
    speed.title = "Fixed event cadence. Original execution timing is not preserved.";
    speed.setAttribute("aria-description", speed.title);
    for (const rate of [1, 2, 4, 10]) speed.add(new Option(rate === 1 ? "1 event/s" : `${rate} events/s`, String(1000 / rate)));
    speed.value = "500";
    speed.addEventListener("change", actions.cadenceChanged);

    position.className = "replay-position";
    scrub.type = "range";
    scrub.min = "0";
    scrub.value = "0";
    scrub.setAttribute("aria-label", "Replay position");
    scrub.addEventListener("input", () => actions.scheduleSeek(Number(scrub.value)));
    // Commit the final position after a drag or a direct jump
    scrub.addEventListener("change", actions.flushSeek);
    this.jump = eventJump(scrub, position, (value) => { actions.scheduleSeek(value); actions.flushSeek(); });
    const seek = element("div");
    seek.className = "seek";
    seek.append(scrub, this.jump.host);

    const navigation = navigationMenu(this.crossing, this.nextMatching, findings.previous, findings.next);
    findings.first.prepend(icon("finding"));
    host.append(transport, speed, findings.first, navigation.menu, seek);
    follow.addEventListener("change", actions.followChanged);
    const disposeOptions = placeReplayOptions(host, navigation.menu,
      checkbox(follow, " Follow cursor"), checkbox(this.pauseAtFinding, " Pause at finding"), loop);
    this.dispose = () => { disposeOptions(); navigation.dispose(); this.jump.dispose(); };
    this.open(0);
  }

  setPlaying(playing: boolean): void {
    const label = playing ? "Pause" : "Play";
    if (this.play.getAttribute("aria-label") === label) return;
    this.play.title = `${label} (Space when focused)`;
    this.play.setAttribute("aria-label", label);
    this.play.replaceChildren(icon(playing ? "pause" : "play"));
  }

  open(total: number): void {
    this.scrub.max = String(total);
    this.scrub.disabled = total === 0;
    this.jump.trigger.setAttribute("aria-disabled", String(this.scrub.disabled));
    this.jump.trigger.tabIndex = this.scrub.disabled ? -1 : 0;
  }
}
