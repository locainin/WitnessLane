// Builds replay navigation, playback and cursor controls
// Leaves cursor and playback state with the replay workspace

import { element } from "../display";
import { action as button } from "../event-display";
import { populateReplayControls, replayCadence } from "./controls";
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
  readonly speed: HTMLSelectElement;
  readonly position = element("span", "No recording open");
  private readonly disposeOptions: () => void;

  constructor(actions: ToolbarActions, findings: FindingReview, loop: HTMLElement) {
    this.previous = button("Previous", () => actions.step(-1));
    this.next = button("Next", () => actions.step(1));
    this.play = button("Play", actions.togglePlay);
    this.crossing = button("Next crossing", actions.crossing);
    this.nextMatching = button("Next matching", actions.nextMatching);
    const cadence = replayCadence(actions.cadenceChanged);
    this.speed = cadence.select;
    this.disposeOptions = populateReplayControls({
      bar: this.host, previous: this.previous, next: this.next, play: this.play, cadence,
      firstFinding: findings.first, menuButtons: [this.crossing, this.nextMatching, findings.previous, findings.next],
      scrub: this.scrub, position: this.position, follow: this.follow, pauseAtFinding: this.pauseAtFinding, loop,
      scheduleSeek: actions.scheduleSeek, flushSeek: actions.flushSeek, followChanged: actions.followChanged,
    });
  }

  dispose(): void { this.disposeOptions(); }
}
