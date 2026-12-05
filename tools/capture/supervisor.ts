// Supervises compiler and target processes during capture
// Drains bounded output and forwards optional raw events
// Handles deadlines, cancellation and process group cleanup

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync } from "node:fs";
import { eventPipe } from "./io/streams";
import { nativeOutput, nativeOutputLimit } from "./io/native-output";
import { outputText } from "./io/native-output";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import type { RawStream } from "./io/streams";
import { FailedCheckStream } from "./bundle";
import { SharedOutput } from "./io/output";
import { sharedEventStream } from "./io/streams";
import { sharedNativeOutput } from "./io/native-output";
import { bootstrapDescriptors, inheritedDescriptors } from "./io/streams";
import { ProcessOwner, type ProcessOwnerConfig } from "./process-owner";
import type { WaitControl } from "./generic/wait/snapshot";
import { constants as osConstants } from "node:os";

export interface Outcome {
  pid: string | null;
  termination: "exited" | "signaled" | "timeout" | "unknown";
  code: string | null;
  signal: string | null;
  elapsedNs: string;
}

export interface RunResult {
  command: string[];
  execution: Outcome;
  stdout: string;
  stderr: string;
  raw: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  rawTruncated: boolean;
  failedChecks?: ReturnType<FailedCheckStream["snapshot"]> | undefined;
  native?: string;
  nativeTruncated?: boolean;
  processBoundaryMarker?: { version: 1; observed: boolean } | undefined;
  controlledStop: boolean;
}

export function publicResult(result: RunResult) {
  const { raw: _raw, native: _native, failedChecks: _checks, ...rest } = result;
  return rest;
}

const groups = new Set<number>();
const ownedGroups = new Set<ProcessOwner>();

function stopGroup(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

export function stopAll(): void {
  for (const pid of groups) stopGroup(pid);
  for (const owner of ownedGroups) void owner.request("K").catch(() => {});
}

function collect(stream: NodeJS.ReadableStream | null, limit: number, archive?: RawStream, onArchiveError?: () => void,
  checks?: FailedCheckStream, incomplete?: () => boolean) {
  const state = { chunks: [] as Buffer[], used: 0, truncated: false };
  let ended = stream === null;
  let forced = false;
  const drained = stream ? new Promise<void>((resolve) => {
    stream.once("end", () => { ended = true; resolve(); });
    stream.once("error", () => { state.truncated = true; resolve(); });
    stream.once("close", () => { if (!ended) state.truncated = true; resolve(); });
  }) : Promise.resolve();
  // Drain after the retention limit so a noisy child cannot block itself
  stream?.on("data", (data: Buffer | string) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    checks?.push(bytes);
    const retained = bytes.subarray(0, Math.max(0, limit - state.used));
    if (retained.length) state.chunks.push(retained);
    state.used += retained.length;
    if (retained.length !== bytes.length) state.truncated = true;
  });
  let forwarded: Promise<void> | undefined;
  if (archive) {
    if (!stream) throw new Error("Raw event stream is unavailable");
    const destination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        archive.write(chunk).then(() => callback(), (error: unknown) =>
          callback(error instanceof Error ? error : new Error("Archive transport failed")));
      },
    });
    destination.on("error", () => {
      stream.unpipe(destination);
      stream.resume();
      onArchiveError?.();
    });
    // Attach rejection handling immediately while the target is still running
    stream.once("close", () => { if (!ended) destination.end(); });
    forwarded = finished(destination).then(() => archive.finish(!ended || forced || !!incomplete?.()));
    forwarded.catch(() => {});
    stream.pipe(destination);
  }
  return { snapshot: () => {
    const decoded = outputText(Buffer.concat(state.chunks), limit);
    return { text: decoded.text, truncated: state.truncated || decoded.truncated || !!incomplete?.() };
  }, reachedEof: () => ended, complete: async () => { await Promise.all([drained, forwarded]); },
  forceClose: () => { if (!ended) { forced = true; state.truncated = true; } } };
}

const cutoffBudgetMs = 2000;

async function waitForChild(child: ChildProcess, deadlineMs: number, beforeStop?: (signal: AbortSignal) => Promise<void>,
  interrupt?: AbortSignal, abandon?: () => void) {
  let timedOut = false;
  let cutoffController: AbortController | undefined;
  const interruptCutoff = () => cutoffController?.abort();
  interrupt?.addEventListener("abort", interruptCutoff, { once: true });
  let deadlineFailure: { error: unknown } | undefined;
  let deadlineTask: Promise<void> | undefined;
  let spawnError: Error | null = null;
  let exited = false;
  const timer = setTimeout(() => {
    if (exited) return;
    timedOut = true;
    // Finish the owned cutoff sample before killing and reaping the target
    if (!beforeStop) { stopGroup(child.pid); return; }
    cutoffController = new AbortController();
    const cutoff = cutoffController;
    const limit = setTimeout(() => cutoff.abort(), cutoffBudgetMs);
    const interrupted = new Promise<false>((resolve) => cutoff.signal.addEventListener("abort", () => resolve(false), { once: true }));
    const work = beforeStop(cutoff.signal).then(() => true as const);
    deadlineTask = (async () => {
      try {
        if (!await Promise.race([work, interrupted])) abandon?.();
      } catch (error) { deadlineFailure = { error }; }
      finally { clearTimeout(limit); if (!exited) stopGroup(child.pid); }
    })();
  }, deadlineMs);
  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("error", (error) => { spawnError = error; resolve({ code: null, signal: null }); });
      // Start the drain deadline when the process exits, even if its pipes stay open
      child.once("exit", (status, killedBy) => {
        exited = true;
        cutoffController?.abort();
        stopGroup(child.pid);
        if (child.pid) groups.delete(child.pid);
        resolve({ code: status, signal: killedBy });
      });
    },
  );
  clearTimeout(timer);
  if (deadlineTask) await deadlineTask;
  interrupt?.removeEventListener("abort", interruptCutoff);
  if (child.pid) groups.delete(child.pid);
  return { code, signal, timedOut, spawnError, deadlineFailure };
}

function outcomeKind(timedOut: boolean, signal: NodeJS.Signals | null, code: number | null): Outcome["termination"] {
  if (timedOut) return "timeout";
  if (signal) return "signaled";
  return code === null ? "unknown" : "exited";
}

interface Monitor {
  abort: AbortController;
  hardAbort: AbortController;
  finished?: Promise<void>;
  stopped: boolean;
  abandoned: boolean;
  error?: unknown;
}

export interface ProcessObservation {
  readonly pid: number;
  readonly control?: WaitControl | undefined;
  raw(): string;
  native(fresh?: boolean): string;
  nativeTruncated(): boolean;
}

type StopWhen = (signal: AbortSignal, observation: ProcessObservation, hardStop: AbortSignal) => Promise<boolean>;
type SampleAtDeadline = (signal: AbortSignal, observation: ProcessObservation) => Promise<void>;

async function stopOnWitness(monitor: Monitor, ready: boolean, stop: () => Promise<boolean>, active: () => boolean): Promise<void> {
  if (ready && !monitor.abandoned && active()) monitor.stopped = await stop();
}

function startMonitor(child: ChildProcess, observation: ProcessObservation | undefined, stopWhen?: StopWhen,
  stop: () => Promise<boolean> = async () => stopGroup(child.pid),
  active: () => boolean = () => child.exitCode === null && child.signalCode === null): Monitor {
  const monitor: Monitor = { abort: new AbortController(), hardAbort: new AbortController(), stopped: false, abandoned: false };
  if (stopWhen && observation) {
    monitor.finished = Promise.resolve().then(() => stopWhen(monitor.abort.signal, observation, monitor.hardAbort.signal)).then((ready) => stopOnWitness(monitor, ready, stop, active)).catch(async (error: unknown) => {
    if (!monitor.abandoned) {
      monitor.error = error;
      await stop();
    }
    });
  }
  return monitor;
}

async function finishMonitor(monitor: Monitor): Promise<boolean> {
  monitor.hardAbort.abort();
  monitor.abort.abort();
  if (!monitor.abandoned) await monitor.finished;
  if (monitor.error) throw monitor.error;
  return monitor.stopped;
}

export async function run(
  command: string[], cwd: string, env: NodeJS.ProcessEnv, deadlineMs: number, rawLimit: number, prefix: readonly string[] = [],
  stopWhen?: StopWhen, signal?: AbortSignal, archive?: RawStream, sampleAtDeadline?: SampleAtDeadline,
  options?: { recorded: boolean; stdoutLimit?: number; owner?: ProcessOwnerConfig | undefined },
): Promise<RunResult> {
  const actual = [...prefix, ...command];
  const executable = actual[0];
  if (!executable) throw new Error("Empty command");
  const stdoutLimit = options?.stdoutLimit ?? 64 * 1024;
  if (!Number.isSafeInteger(stdoutLimit) || stdoutLimit < 0 || stdoutLimit > 8 * 1024 * 1024) throw new RangeError("Invalid stdout limit");
  if (options?.recorded) {
    // Inspect application descriptors before allocating recorder files
    const inherited = inheritedDescriptors();
    const token = randomBytes(16);
    const checks = new FailedCheckStream(rawLimit);
    const channel = new SharedOutput(token, Math.max(rawLimit, archive?.limit ?? 0));
    try {
      const journal = new SharedOutput(token, nativeOutputLimit);
      try {
        const [eventFd, nativeFd] = bootstrapDescriptors(channel.fd, journal.fd);
        try {
          const shared = { channel, stream: sharedEventStream(channel, checks), checks, inherited, eventFd, nativeFd };
          try {
            if (signal?.aborted) throw new Error("Capture interrupted before launch");
            const metadata = `${token.toString("hex")}:${eventFd}:${nativeFd}`;
            return await runChild(actual, executable, cwd, { ...env, WL_OBSERVER_TRANSPORT: metadata }, deadlineMs,
              rawLimit, sharedNativeOutput(journal), stopWhen, signal, archive, sampleAtDeadline, shared, stdoutLimit,
              options?.owner, prefix.length);
          } finally { shared.stream.reader.destroy(); }
        } finally { try { closeSync(eventFd); } finally { closeSync(nativeFd); } }
      } finally { journal.close(); }
    } finally { channel.close(); }
  }
  const native = await nativeOutput();
  try {
    if (signal?.aborted) throw new Error("Capture interrupted before launch");
    return await runChild(actual, executable, cwd, env, deadlineMs, rawLimit, native, stopWhen, signal, archive, sampleAtDeadline,
      undefined, stdoutLimit, options?.owner, prefix.length);
  }
  finally { native.close(); }
}

interface NativeOutput {
  fd: number;
  read(fresh?: boolean): { text: string; truncated: boolean };
  finish?(): void;
}

type SharedCapture = { channel: SharedOutput; stream: ReturnType<typeof sharedEventStream>; checks: FailedCheckStream;
  inherited: readonly [number | "ignore", number | "ignore"]; eventFd: number; nativeFd: number };

function captureStdio(shared: SharedCapture | undefined, events: ReturnType<typeof eventPipe> | null,
  native: NativeOutput): Array<number | "ignore" | "pipe"> {
  if (!shared) return ["ignore", "pipe", "pipe", events?.writer ?? "pipe", native.fd];
  const stdio: Array<number | "ignore" | "pipe"> = Array(Math.max(shared.eventFd, shared.nativeFd) + 1).fill("ignore");
  stdio[1] = "pipe"; stdio[2] = "pipe";
  [stdio[3], stdio[4]] = shared.inherited;
  stdio[shared.eventFd] = shared.eventFd;
  stdio[shared.nativeFd] = shared.nativeFd;
  return stdio;
}

async function drainOutput(child: ChildProcess, stdout: ReturnType<typeof collect>, stderr: ReturnType<typeof collect>,
  raw: ReturnType<typeof collect>, eventStream: Readable | null, shared?: SharedCapture): Promise<void> {
  const timer = setTimeout(() => {
    stdout.forceClose(); stderr.forceClose();
    for (const pipe of [child.stdout, child.stderr]) pipe?.destroy();
    if (!shared) { raw.forceClose(); eventStream?.destroy(); }
  }, 200);
  try { await Promise.all([stdout.complete(), stderr.complete(), raw.complete()]); }
  finally { clearTimeout(timer); }
}

async function finishOwned(owner: ProcessOwner): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([owner.request("F"), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The process owner did not finish cleanup")), 2500);
    })]);
  } finally { clearTimeout(timer); }
}

async function runChild(actual: string[], executable: string, cwd: string, env: NodeJS.ProcessEnv, deadlineMs: number,
  rawLimit: number, native: NativeOutput, stopWhen?: StopWhen, signal?: AbortSignal, archive?: RawStream,
  sampleAtDeadline?: SampleAtDeadline, shared?: SharedCapture,
  stdoutLimit = 64 * 1024, ownerConfig?: ProcessOwnerConfig, prefixLength = 0): Promise<RunResult> {
  if (ownerConfig) return runOwnedChild(actual, cwd, env, deadlineMs, rawLimit, native, stopWhen, signal,
    archive, sampleAtDeadline, shared, stdoutLimit, ownerConfig, prefixLength);
  const started = process.hrtime.bigint();
  const events = !shared && process.platform === "linux" ? eventPipe() : null;
  let child: ChildProcess;
  try {
    const stdio = captureStdio(shared, events, native);
    child = spawn(executable, actual.slice(1), { cwd, env, detached: true, stdio });
  } catch (error) {
    events?.reader.destroy();
    throw error;
  } finally {
    if (events) closeSync(events.writer);
  }
  if (child.pid) groups.add(child.pid);
  let monitor: Monitor | undefined;
  const cancel = () => {
    if (monitor) { monitor.abandoned = true; monitor.hardAbort.abort(); monitor.abort.abort(); }
    if (child.exitCode === null && child.signalCode === null) stopGroup(child.pid);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const stdout = collect(child.stdout, stdoutLimit);
  const stderr = collect(child.stderr, 64 * 1024);
  const checks = shared?.checks ?? new FailedCheckStream(rawLimit);
  const eventStream = shared?.stream.reader ?? events?.reader ?? child.stdio[3] as Readable | null;
  const boundary = () => shared?.channel.boundary ?? false;
  const sourceIncomplete = shared ? () => shared.channel.truncated || boundary() : undefined;
  const raw = collect(eventStream, rawLimit, archive, () => stopGroup(child.pid), shared ? undefined : checks, sourceIncomplete);
  let lastNative = { text: "", truncated: false };
  const observation: ProcessObservation | undefined = child.pid ? { pid: child.pid, raw: () => raw.snapshot().text,
    native: (fresh) => { lastNative = native.read(fresh); return lastNative.text; },
    nativeTruncated: () => boundary() || lastNative.truncated || native.read().truncated } : undefined;
  monitor = startMonitor(child, observation, stopWhen);
  const currentMonitor = monitor;
  const beforeStop = sampleAtDeadline && observation ? async (cutoff: AbortSignal) => {
    currentMonitor.abort.abort();
    await currentMonitor.finished;
    if (currentMonitor.error) throw currentMonitor.error;
    if (!currentMonitor.stopped && !cutoff.aborted && child.exitCode === null && child.signalCode === null) {
      await sampleAtDeadline(cutoff, observation);
    }
  } : undefined;
  let waited: Awaited<ReturnType<typeof waitForChild>>;
  try { waited = await waitForChild(child, deadlineMs, beforeStop, signal, () => {
    currentMonitor.abandoned = true;
    currentMonitor.hardAbort.abort();
    currentMonitor.abort.abort();
  }); }
  finally { signal?.removeEventListener("abort", cancel); }
  const { code, signal: nativeSignal, timedOut, spawnError, deadlineFailure } = waited;
  const controlledStop = await finishMonitor(currentMonitor);
  native.finish?.();
  shared?.stream.finish();
  // An open descendant pipe must not delay the result indefinitely
  await drainOutput(child, stdout, stderr, raw, eventStream, shared);
  const elapsedNs = (process.hrtime.bigint() - started).toString();
  const termination = outcomeKind(timedOut, nativeSignal, code);
  const errorText = stderr.snapshot();
  const output = stdout.snapshot();
  const records = raw.snapshot();
  const nativeRecords = native.read(true);
  if (deadlineFailure) throw deadlineFailure.error;
  return {
    command: actual,
    execution: { pid: child.pid ? String(child.pid) : null, termination, code: timedOut || code === null ? null : String(code), signal: nativeSignal, elapsedNs },
    stdout: output.text,
    stderr: spawnError ? `${errorText.text}${String(spawnError)}\n` : errorText.text,
    raw: records.text,
    stdoutTruncated: output.truncated,
    stderrTruncated: errorText.truncated,
    rawTruncated: records.truncated,
    failedChecks: checks.snapshot(!raw.reachedEof() || !!sourceIncomplete?.()),
    native: nativeRecords.text,
    nativeTruncated: nativeRecords.truncated || boundary(),
    ...(shared ? { processBoundaryMarker: { version: 1 as const, observed: boundary() } } : {}),
    controlledStop,
  };
}

async function runOwnedChild(actual: string[], cwd: string, env: NodeJS.ProcessEnv, deadlineMs: number,
  rawLimit: number, native: NativeOutput, stopWhen: StopWhen | undefined, signal: AbortSignal | undefined,
  archive: RawStream | undefined, sampleAtDeadline: SampleAtDeadline | undefined, shared: SharedCapture | undefined,
  stdoutLimit: number, config: ProcessOwnerConfig, prefixLength: number): Promise<RunResult> {
  const started = process.hrtime.bigint();
  const events = !shared && process.platform === "linux" ? eventPipe() : null;
  let owner: ProcessOwner;
  try {
    const stdio = captureStdio(shared, events, native);
    owner = await ProcessOwner.start(config, actual.slice(0, prefixLength), actual.slice(prefixLength), cwd, env, stdio, signal);
  } catch (error) {
    events?.reader.destroy();
    throw error;
  } finally { if (events) closeSync(events.writer); }
  ownedGroups.add(owner);
  const child = owner.child;
  let monitor: Monitor | undefined;
  let cutoff: AbortController | undefined;
  let timedOut = false;
  let exited = false;
  let deadlineFailure: { error: unknown } | undefined;
  let deadlineTask: Promise<void> | undefined;
  const requests: Promise<boolean>[] = [];
  const kill = () => {
    const request = owner.request("K");
    requests.push(request);
    request.catch(() => {});
    return request;
  };
  const cancel = () => {
    cutoff?.abort();
    if (monitor) { monitor.abandoned = true; monitor.hardAbort.abort(); monitor.abort.abort(); }
    void kill();
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const stdout = collect(child.stdout, stdoutLimit);
  const stderr = collect(child.stderr, 64 * 1024);
  const checks = shared?.checks ?? new FailedCheckStream(rawLimit);
  const eventStream = shared?.stream.reader ?? events?.reader ?? child.stdio[3] as Readable | null;
  const boundary = () => shared?.channel.boundary ?? false;
  const sourceIncomplete = shared ? () => shared.channel.truncated || boundary() : undefined;
  const raw = collect(eventStream, rawLimit, archive, () => { void kill(); }, shared ? undefined : checks, sourceIncomplete);
  let observation: ProcessObservation | undefined;
  const timer = setTimeout(() => {
    if (exited || signal?.aborted) return;
    timedOut = true;
    if (!sampleAtDeadline || !observation || !monitor) { void kill(); return; }
    cutoff = new AbortController();
    const current = cutoff;
    const currentMonitor = monitor;
    const currentObservation = observation;
    const limit = setTimeout(() => current.abort(), cutoffBudgetMs);
    const interrupted = new Promise<false>((resolve) => current.signal.addEventListener("abort", () => resolve(false), { once: true }));
    const work = (async () => {
      currentMonitor.abort.abort();
      await currentMonitor.finished;
      if (currentMonitor.error) throw currentMonitor.error;
      if (!currentMonitor.stopped && !current.signal.aborted && !exited) await sampleAtDeadline(current.signal, currentObservation);
      return true as const;
    })();
    deadlineTask = (async () => {
      try {
        if (!await Promise.race([work, interrupted])) {
          currentMonitor.abandoned = true;
          currentMonitor.hardAbort.abort();
          currentMonitor.abort.abort();
        }
      } catch (error) { deadlineFailure = { error }; }
      finally { clearTimeout(limit); if (!exited) await kill(); }
    })();
    deadlineTask.catch(() => {});
  }, deadlineMs);
  try {
    const launch = await owner.startResult();
    let code: number | null = null;
    let nativeSignal: NodeJS.Signals | null = null;
    let controlledStop = false;
    if (launch.pid !== null) {
      let lastNative = { text: "", truncated: false };
      if (!child.pid) throw new Error("The process owner has no identity");
      const control: WaitControl = { parentPid: child.pid,
        signal: (requested) => owner.request(requested === "SIGSTOP" ? "S" : "C"), retain: () => owner.retain() };
      observation = { pid: launch.pid, control, raw: () => raw.snapshot().text,
        native: (fresh) => { lastNative = native.read(fresh); return lastNative.text; },
        nativeTruncated: () => boundary() || lastNative.truncated || native.read().truncated };
      monitor = startMonitor(child, observation, stopWhen, kill, () => !exited && !signal?.aborted);
      const exit = await owner.exitResult();
      exited = true;
      cutoff?.abort();
      code = exit.code;
      if (exit.signal !== null) {
        nativeSignal = (Object.entries(osConstants.signals).find(([, value]) => value === exit.signal)?.[0] ?? null) as NodeJS.Signals | null;
      }
      clearTimeout(timer);
      if (deadlineTask) await deadlineTask;
      controlledStop = await finishMonitor(monitor);
    } else {
      exited = true;
      clearTimeout(timer);
      if (deadlineTask) await deadlineTask;
    }
    // Close the lease gate before final cleanup so abandoned callbacks cannot reacquire the target
    await Promise.all([owner.retire(), ...requests]);
    await finishOwned(owner);
    native.finish?.();
    shared?.stream.finish();
    await drainOutput(child, stdout, stderr, raw, eventStream, shared);
    const elapsedNs = (process.hrtime.bigint() - started).toString();
    const output = stdout.snapshot();
    const diagnostics = stderr.snapshot();
    const records = raw.snapshot();
    const nativeRecords = native.read(true);
    if (deadlineFailure && !signal?.aborted) throw deadlineFailure.error;
    const termination = signal?.aborted ? (nativeSignal ? "signaled" : "unknown") : outcomeKind(timedOut, nativeSignal, code);
    return {
      command: actual,
      execution: { pid: launch.pid === null ? null : String(launch.pid), termination,
        code: timedOut || code === null ? null : String(code), signal: nativeSignal, elapsedNs },
      stdout: output.text, stderr: launch.error ? `${diagnostics.text}${launch.error}: ${actual[prefixLength]}\n` : diagnostics.text,
      raw: records.text, stdoutTruncated: output.truncated, stderrTruncated: diagnostics.truncated,
      rawTruncated: records.truncated, failedChecks: checks.snapshot(!raw.reachedEof() || !!sourceIncomplete?.()),
      native: nativeRecords.text, nativeTruncated: nativeRecords.truncated || boundary(),
      ...(shared ? { processBoundaryMarker: { version: 1 as const, observed: boundary() } } : {}), controlledStop,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    monitor?.hardAbort.abort();
    monitor?.abort.abort();
    ownedGroups.delete(owner);
    await owner.close();
  }
}
