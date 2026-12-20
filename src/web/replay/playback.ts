// Controls play, pause, seek and replay loops
// Advances the shared cursor at the chosen cadence
// Keeps manual seeking separate from timer advancement

export type LoopMode = "off" | "recording" | "range" | "finding";
// Positions describe cuts before and after the events in the loop
export interface PlaybackRange { start: number; end: number }

type Phase = "playing" | "paused" | "ended";
interface PlaybackOptions {
  length(): number;
  cursor(): number;
  move(position: number, instant: boolean): void;
  isFinding(position: number): boolean;
  pauseAtFinding(): boolean;
  cadence(): number;
  onPhase(phase: Phase): void;
  onChange(): void;
}

type PlaybackState =
  | { readonly kind: "paused" }
  | { readonly kind: "ended" }
  | { readonly kind: "playing"; readonly timer: ReturnType<typeof setInterval>; readonly generation: number };

type LoopState =
  | { readonly mode: "off" }
  | { readonly mode: "recording" }
  | { readonly mode: "range" | "finding"; readonly range: PlaybackRange };

export class PlaybackController {
  private timerGeneration = 0;
  private playback: PlaybackState = { kind: "paused" };
  private loop: LoopState = { mode: "off" };

  constructor(private readonly options: PlaybackOptions) {}

  get playing(): boolean { return this.playback.kind === "playing"; }
  get canPlay(): boolean {
    const length = this.options.length();
    return length > 0 && (this.loop.mode !== "off" || this.options.cursor() < length);
  }

  setLoop(mode: LoopMode, range?: PlaybackRange): boolean {
    if (mode === "range" || mode === "finding") {
      if (!this.validRange(range)) return false;
      this.pause();
      this.loop = { mode, range: { ...range } };
    } else {
      this.pause();
      this.loop = { mode };
    }
    this.options.onChange();
    return true;
  }

  private validRange(range: PlaybackRange | undefined): range is PlaybackRange {
    return !!range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
      range.start >= 0 && range.start < range.end && range.end <= this.options.length();
  }

  private bounds(): PlaybackRange {
    return this.loop.mode === "range" || this.loop.mode === "finding"
      ? this.loop.range
      : { start: 0, end: this.options.length() };
  }

  private stopTimer(next: "paused" | "ended"): void {
    this.timerGeneration += 1;
    if (this.playback.kind === "playing") clearInterval(this.playback.timer);
    this.playback = { kind: next };
  }

  private schedule(): void {
    const generation = ++this.timerGeneration;
    const timer = setInterval(() => {
      if (this.playback.kind !== "playing" || this.playback.generation !== generation) return;
      this.tick();
    }, this.options.cadence());
    this.playback = { kind: "playing", timer, generation };
  }

  start(): void {
    if (this.playing || !this.canPlay) return;
    const { start, end } = this.bounds();
    const current = this.options.cursor();
    if (current < start || current >= end) this.options.move(start, true);
    this.schedule();
    this.options.onPhase("playing");
    this.options.onChange();
  }

  private tick(): void {
    const { start, end } = this.bounds();
    const current = this.options.cursor();
    if (current >= end) {
      if (this.loop.mode === "off") this.finish("ended");
      else this.options.move(start, true);
      return;
    }
    const next = current + 1;
    this.options.move(next, false);
    if (this.options.pauseAtFinding() && this.options.isFinding(next)) this.finish("paused");
    else if (next >= end && this.loop.mode === "off") this.finish("ended");
  }

  private finish(phase: "paused" | "ended"): void {
    if (!this.playing) return;
    this.stopTimer(phase);
    this.options.onPhase(phase);
    this.options.onChange();
  }

  pause(): void {
    if (!this.playing) return;
    this.finish("paused");
  }

  seek(position: number, instant = false): void {
    this.pause();
    if (this.playback.kind === "ended") { this.playback = { kind: "paused" }; this.options.onPhase("paused"); }
    this.options.move(Math.max(0, Math.min(this.options.length(), position)), instant);
  }

  changeSpeed(): void {
    if (!this.playing) return;
    this.stopTimer("paused");
    this.schedule();
    this.options.onChange();
  }

  reset(): void {
    const ended = this.playback.kind === "ended";
    this.pause();
    this.playback = { kind: "paused" };
    this.loop = { mode: "off" };
    if (ended) this.options.onPhase("paused");
    this.options.onChange();
  }

  dispose(): void { this.pause(); }
}
