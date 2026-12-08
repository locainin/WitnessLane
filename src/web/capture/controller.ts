// Coordinates the browser capture job lifecycle
// Starts, polls and cancels one owned request at a time
// Preserves request identity across transient failures

import type { CaptureJob, RunRequest } from "../../core/capture";

interface CaptureOptions {
  create: (request: RunRequest) => Promise<CaptureJob>;
  status: (id: string, signal: AbortSignal) => Promise<CaptureJob>;
  cancel: (id: string) => Promise<CaptureJob>;
  onUpdate: (job: CaptureJob) => void;
  onRetry: () => void;
  onComplete: (job: CaptureJob, signal: AbortSignal) => void | Promise<void>;
  onError: (error: unknown) => void;
  onIdle: () => void;
  pollMs: number;
}

interface ActiveCapture {
  request: RunRequest;
  cancelRequested: boolean;
  wake: (() => void) | null;
  poll: AbortController | null;
  download: AbortController | null;
}

interface CaptureProgress {
  job: CaptureJob;
  delay: number;
  cancelSent: boolean;
}

function terminal(job: CaptureJob): boolean {
  return job.phase === "ready" || job.phase === "failed" || job.phase === "canceled";
}

function networkError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError"));
}

function retryable(error: unknown, serverErrors: boolean): boolean {
  if (networkError(error)) return true;
  if (!serverErrors || !(error instanceof Error) || !("status" in error) || typeof error.status !== "number") return false;
  return error.status === 429 || error.status >= 500;
}

function downloadCanceled(): DOMException {
  return new DOMException("Recording download canceled.", "AbortError");
}

function checkDownloadCanceled(signal?: AbortSignal): void {
  if (signal?.aborted) throw downloadCanceled();
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = (): void => { signal.removeEventListener("abort", cancel); reject(downloadCanceled()); };
    signal.addEventListener("abort", cancel, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", cancel); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", cancel); reject(error); },
    );
    if (signal.aborted) cancel();
  });
}

// Poll one owned job, keeping cancellation pending across a slow create request
export class CaptureController {
  private active: ActiveCapture | null = null;

  constructor(private readonly options: CaptureOptions) {}

  start(request: RunRequest): boolean {
    if (this.active !== null) return false;
    const capture: ActiveCapture = { request, cancelRequested: false, wake: null, poll: null, download: null };
    this.active = capture;
    void this.run(capture);
    return true;
  }

  cancel(): void {
    if (this.active === null) return;
    this.active.cancelRequested = true;
    // Interrupt a read-only poll so cancellation can reach the owned job
    this.active.poll?.abort();
    this.active.download?.abort();
    this.active.wake?.();
  }

  dispose(): void {
    const capture = this.active;
    this.active = null;
    capture?.poll?.abort();
    capture?.download?.abort();
    capture?.wake?.();
  }

  private async wait(capture: ActiveCapture, delay: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, delay);
      function done(): void {
        clearTimeout(timer);
        capture.wake = null;
        resolve();
      }
      capture.wake = done;
    });
  }

  private verify(capture: ActiveCapture, job: CaptureJob, previous?: CaptureJob): void {
    this.verifySource(capture, job, previous);
    this.verifyWorker(capture, job, previous);
  }

  private verifySource(capture: ActiveCapture, job: CaptureJob, previous?: CaptureJob): void {
    if (job.inspectionId !== capture.request.inspectionId || job.sourceHash !== capture.request.expectedSourceHash || (previous && job.id !== previous.id)) {
      throw new Error("Capture response has a different source identity.");
    }
  }

  private verifyWorker(capture: ActiveCapture, job: CaptureJob, previous?: CaptureJob): void {
    if (capture.request.expectedWorkerGeneration && (job.workerGeneration !== capture.request.expectedWorkerGeneration || !job.capturePlanId)) {
      throw new Error("Capture response has a different worker or plan identity.");
    }
    if (previous && (job.workerGeneration !== previous.workerGeneration || job.capturePlanId !== previous.capturePlanId)) {
      throw new Error("Capture response has a different worker or plan identity.");
    }
  }

  private async retry<T>(capture: ActiveCapture, operation: () => Promise<T>, delay: number, serverErrors: boolean, signal?: AbortSignal): Promise<{ value: T; delay: number } | null> {
    while (this.active === capture) {
      try {
        const pending = operation();
        const value = await (signal ? abortable(pending, signal) : pending);
        return { value, delay };
      }
      catch (error) {
        const next = await this.retryFailure(capture, error, delay, serverErrors, signal);
        if (next === null) return null;
        delay = next;
      }
    }
    return null;
  }

  private async retryFailure(capture: ActiveCapture, error: unknown, delay: number, serverErrors: boolean, signal?: AbortSignal): Promise<number | null> {
    if (this.active !== capture) return null;
    checkDownloadCanceled(signal);
    if (!retryable(error, serverErrors)) throw error;
    this.options.onRetry();
    checkDownloadCanceled(signal);
    await this.wait(capture, delay);
    checkDownloadCanceled(signal);
    return Math.min(delay * 2, 4000);
  }

  private notify(capture: ActiveCapture, job: CaptureJob, cancelSent = false): void {
    // Terminal updates own their download separately from native cancellation
    if (terminal(job)) {
      capture.download = new AbortController();
      // A completed job may arrive after Cancel but before a download exists
      if (capture.cancelRequested && !cancelSent && job.recordingAvailable) capture.download.abort();
    }
    this.options.onUpdate(job);
  }

  private async create(capture: ActiveCapture): Promise<CaptureProgress | null> {
    // A lost create response is retried with the same idempotency key
    const result = await this.retry(capture, () => this.options.create(capture.request), this.options.pollMs, false);
    if (result === null || this.active !== capture) return null;
    this.verify(capture, result.value);
    this.notify(capture, result.value);
    return { job: result.value, delay: result.delay, cancelSent: false };
  }

  private async poll(capture: ActiveCapture, id: string): Promise<CaptureJob> {
    const poll = new AbortController();
    capture.poll = poll;
    try { return await this.options.status(id, poll.signal); }
    finally { capture.poll = null; }
  }

  private async update(capture: ActiveCapture, progress: CaptureProgress): Promise<void> {
    const id = progress.job.id;
    let job: CaptureJob;
    if (capture.cancelRequested && !progress.cancelSent) {
      job = await this.options.cancel(id);
      progress.cancelSent = true;
    } else job = await this.poll(capture, id);
    if (this.active !== capture) return;
    this.verify(capture, job, progress.job);
    progress.job = job;
    progress.delay = this.options.pollMs;
    this.notify(capture, job, progress.cancelSent);
  }

  private async pollFailure(capture: ActiveCapture, progress: CaptureProgress, error: unknown): Promise<void> {
    if (this.active !== capture) return;
    if (capture.cancelRequested && !progress.cancelSent && error instanceof DOMException && error.name === "AbortError") return;
    if (!retryable(error, true)) throw error;
    this.options.onRetry();
    progress.delay = Math.min(progress.delay * 2, 4000);
    // A failed cancellation also waits before its next attempt
    if (capture.cancelRequested && !progress.cancelSent) await this.wait(capture, progress.delay);
  }

  private async step(capture: ActiveCapture, progress: CaptureProgress): Promise<void> {
    if (!capture.cancelRequested || progress.cancelSent) {
      await this.wait(capture, progress.delay);
      if (this.active !== capture) return;
    }
    try { await this.update(capture, progress); }
    catch (error) { await this.pollFailure(capture, progress, error); }
  }

  private async watch(capture: ActiveCapture, progress: CaptureProgress): Promise<void> {
    while (!terminal(progress.job) && this.active === capture) await this.step(capture, progress);
  }

  private async run(capture: ActiveCapture): Promise<void> {
    try {
      const created = await this.create(capture);
      if (created === null) return;
      await this.watch(capture, created);
      const download = capture.download;
      if (download === null || this.active !== capture) return;
      // A lost download can be retried without starting another native run
      await this.retry(capture, () => Promise.resolve(this.options.onComplete(created.job, download.signal)), created.delay, true, download.signal);
    } catch (error) {
      if (this.active === capture) this.options.onError(error);
    } finally {
      if (this.active === capture) {
        this.active = null;
        this.options.onIdle();
      }
    }
  }
}
