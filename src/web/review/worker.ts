// Owns a single background review request and its deadline
// Caches only completed analyses for the exact immutable recording
// Cancels stale work before another run can publish results

import type { TimelineReview } from "../../core/review/recording";
import type { ValidatedTrace } from "../../core/trace";
import { freezeSnapshot } from "../../core/trace/snapshot";
import type { ReviewReply, ReviewWork } from "./protocol";

interface CachedReview {
  readonly evidence: ReviewWork["evidence"];
  readonly checks: ReviewWork["checks"];
  readonly review: TimelineReview;
}
const cached = new WeakMap<ValidatedTrace, CachedReview>();
const deadlineMs = 20_000;

function workerScript(): { url: string; release: () => void } {
  if (location.protocol !== "file:") {
    // The viewer and worker are deployed together, even on a nested review URL
    const entry = globalThis.document?.querySelector<HTMLScriptElement>('script[type="module"][src$="/app.js"]');
    const url = entry ? new URL("analysis-worker.js", entry.src).href : "/analysis-worker.js";
    return { url, release: () => {} };
  }
  const encoded = document.querySelector("#embedded-analysis-worker")?.textContent;
  if (!encoded) throw new Error("The offline analysis worker is unavailable.");
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
  return { url, release: () => URL.revokeObjectURL(url) };
}

export function startReview(work: ReviewWork, complete: (reply: ReviewReply) => void): () => void {
  const existing = cached.get(work.trace);
  if (existing && existing.evidence === work.evidence && existing.checks === work.checks) {
    let canceled = false;
    queueMicrotask(() => { if (!canceled) complete({ kind: "ready", result: existing.review }); });
    return () => { canceled = true; };
  }
  let worker: Worker | undefined;
  let script: ReturnType<typeof workerScript> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = true;

  const cancel = (): void => {
    pending = false;
    clearTimeout(timer);
    worker?.terminate();
    script?.release();
  };
  const finish = (reply: ReviewReply): void => {
    if (!pending) return;
    cancel();
    if (reply.kind === "ready") {
      freezeSnapshot(reply.result);
      cached.set(work.trace, { evidence: work.evidence, checks: work.checks, review: reply.result });
    }
    complete(reply);
  };

function isReviewReply(value: unknown): value is ReviewReply {
  if (value === null || typeof value !== "object" || !("kind" in value)) return false;
  if (value.kind === "ready") return "result" in value && value.result !== null && typeof value.result === "object";
  if (value.kind === "error") return "message" in value && typeof value.message === "string";
  return false;
}

  try {
    script = workerScript();
    worker = new Worker(script.url);
    worker.onmessage = ({ data }: MessageEvent<unknown>) => finish(isReviewReply(data)
      ? data
      : { kind: "error", message: "The analysis worker returned an invalid response." });
    worker.onerror = () => finish({ kind: "error", message: "The analysis worker stopped unexpectedly." });
    worker.onmessageerror = () => finish({ kind: "error", message: "The analysis response could not be read." });
    timer = setTimeout(() => finish({ kind: "error", message: "Recording analysis reached its time bound." }), deadlineMs);
    worker.postMessage(work);
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "The analysis worker could not start.";
    cancel();
    let canceled = false;
    queueMicrotask(() => { if (!canceled) complete({ kind: "error", message }); });
    return () => { canceled = true; };
  }
  return cancel;
}
