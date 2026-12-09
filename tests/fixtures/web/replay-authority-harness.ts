// Exercises replay directly with independently supplied evidence

import { readRecording } from "../../../src/core/recording/index";
import { executeReview } from "../../../src/web/review/execution";
import type { ReviewWork } from "../../../src/web/review/protocol";
import { ReplayView } from "../../../src/web/replay-view";
import type { RecordedFinding } from "../../../src/core/review/recording";

class DelayedWorker {
  static pending: DelayedWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  private work: ReviewWork | null = null;

  postMessage(work: ReviewWork): void { this.work = work; DelayedWorker.pending.push(this); }
  terminate(): void {}
  release(findings?: readonly RecordedFinding[]): void {
    if (!this.work) throw new Error("Expected pending work");
    const reply = executeReview(this.work);
    // A supplied review isolates navigation from evidence qualification
    const data = findings && reply.kind === "ready" ? { ...reply, result: { ...reply.result, findings } } : reply;
    this.onmessage?.({ data } as MessageEvent);
  }
}

declare global {
  interface Window {
    replayAuthorityHarness: {
      open: (input: string, other?: string) => Promise<void>;
      release: (index: number, findings?: readonly RecordedFinding[]) => void;
    };
  }
}

Object.defineProperty(window, "Worker", { configurable: true, value: DelayedWorker });
const host = document.createElement("main");
document.body.replaceChildren(host);
const view = new ReplayView(host, () => {});
window.replayAuthorityHarness = {
  async open(input, other) {
    const recording = await readRecording(input);
    if (!recording.timeline) throw new Error("Expected timeline");
    if (other === undefined) {
      view.open(recording.timeline, "fixture");
      return;
    }
    const unrelated = await readRecording(other);
    if (!unrelated.native) throw new Error("Expected other native evidence");
    // The old call shape lets this test challenge mismatched JavaScript callers
    Reflect.apply(view.open, view, [recording.timeline, "fixture", "imported",
      unrelated.native.envelope, unrelated.native.additionalFailedChecks]);
  },
  release(index, findings) { DelayedWorker.pending[index]?.release(findings); },
};
