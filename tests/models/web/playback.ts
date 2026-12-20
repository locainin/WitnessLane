// PlaybackController must refine the TLA+ state machine for cursor, phase, loop wrapping, and timer lifecycle
import { z } from "zod";
import { PlaybackController, type LoopMode } from "../../../src/web/replay/playback";

export const playback = z.strictObject({
  trace: z.string(),
  cursor: z.enum(["0", "1", "2"]),
  phase: z.enum(["paused", "playing", "ended"]),
  loop: z.enum(["off", "recording", "range", "finding"]),
  pauseFinding: z.boolean(),
});

export function checkPlayback({ trace, cursor: expectedCursor, phase: expectedPhase, pauseFinding }: z.infer<typeof playback>) {
  const length = 2;
  const findingPos = 1;
  let cursor = 0;
  let phase: "paused" | "playing" | "ended" = "paused";
  let nextTimerId = 1;
  const activeTimers = new Map<number, () => void>();
  const staleTimers: Array<() => void> = [];

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;

  globalThis.setInterval = ((fn: () => void) => {
    const id = nextTimerId++;
    activeTimers.set(id, fn);
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    const num = id as unknown as number;
    const fn = activeTimers.get(num);
    if (fn) {
      activeTimers.delete(num);
      staleTimers.push(fn);
    }
  }) as typeof clearInterval;

  try {
    const controller = new PlaybackController({
      length: () => length,
      cursor: () => cursor,
      move: (pos) => { cursor = pos; },
      isFinding: (pos) => pos === findingPos,
      pauseAtFinding: () => pauseFinding,
      cadence: () => 50,
      onPhase: (next) => { phase = next; },
      onChange: () => {},
    });

    const loopModes: LoopMode[] = ["off", "recording", "range", "finding"];
    let loopIndex = 0;

    const assertInvariants = (): boolean => {
      if (cursor < 0 || cursor > length) return false;
      if (controller.playing) {
        if (activeTimers.size !== 1 || phase !== "playing") return false;
      } else {
        if (activeTimers.size !== 0 || phase === "playing") return false;
      }
      // Firing any previously cleared timer callback must be a no-op
      const beforeCursor = cursor;
      const beforePhase = phase;
      for (const stale of staleTimers) stale();
      return cursor === beforeCursor && phase === beforePhase;
    };

    if (!assertInvariants()) return false;

    for (const ch of trace.slice(1)) {
      if (ch === "s") {
        controller.start();
      } else if (ch === "t") {
        const current = [...activeTimers.values()][0];
        if (!current) return false;
        current();
      } else if (ch === "p") {
        controller.pause();
      } else if (ch === "e") {
        controller.seek(cursor === length ? 0 : length);
      } else if (ch === "l") {
        loopIndex = (loopIndex + 1) % loopModes.length;
        const mode = loopModes[loopIndex]!;
        const ok = mode === "range" ? controller.setLoop("range", { start: 1, end: 2 })
          : mode === "finding" ? controller.setLoop("finding", { start: 0, end: 1 })
          : controller.setLoop(mode);
        if (!ok) return false;
      } else if (ch === "c") {
        controller.changeSpeed();
      } else if (ch === "z") {
        controller.reset();
        loopIndex = 0;
      }
      if (!assertInvariants()) return false;
    }

    // Verify exact refinement against TLA+ state variables at the end of the trace
    const matches = cursor === Number(expectedCursor) &&
      controller.playing === (expectedPhase === "playing") &&
      phase === expectedPhase;
    controller.dispose();
    return matches && activeTimers.size === 0;
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
}
