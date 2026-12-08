// Owns parser and planner child processes
// Bounds their input, output and running time
// Waits for child cleanup before admitting another request

import { fileURLToPath } from "node:url";
import { z } from "zod";
import { FactsSchema, RegionSchema, type SourceFacts } from "../core/source/protocol";
import { CapturePlanSchema } from "../core/capture";
import type { PlanRequest, PlanResult } from "../../tools/standalone/plan";

const maxOutputBytes = 1024 * 1024;
const maxErrorBytes = 64 * 1024;
const replySchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), facts: FactsSchema }),
  z.strictObject({ ok: z.literal(false), code: z.enum(["PARSE_FAILED", "PARSE_TIMEOUT"]) }),
]);
const planReplySchema = z.union([
  z.strictObject({ ok: z.literal(true), plan: CapturePlanSchema }),
  z.strictObject({ ok: z.literal(false), code: z.literal("REGION_SELECTION_REQUIRED"), message: z.string().max(512),
    regions: z.array(RegionSchema).max(24), allowNone: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), code: z.string().max(64), message: z.string().max(512) }),
]);

type FailureCode = "PARSE_FAILED" | "PARSE_TIMEOUT";

export class ParserProcessError extends Error {
  constructor(readonly code: FailureCode) { super(code); }
}

async function readOutput(stream: ReadableStream<Uint8Array>, limit: number, fail: () => void): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let exceeded = false;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit && !exceeded) {
        exceeded = true;
        chunks.length = 0;
        // Stop the child but keep draining until the pipe closes
        fail();
      }
      if (!exceeded) chunks.push(part.value);
    }
    return exceeded ? null : Buffer.concat(chunks);
  } catch {
    fail();
    return null;
  } finally {
    reader.releaseLock();
  }
}

function decodeReply(bytes: Uint8Array): SourceFacts {
  try {
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const reply = replySchema.parse(data);
    if (!reply.ok) throw new ParserProcessError(reply.code);
    return reply.facts;
  } catch (error) {
    if (error instanceof ParserProcessError) throw error;
    throw new ParserProcessError("PARSE_FAILED");
  }
}

function launch(childUrl: URL, input: unknown) {
  try {
    // Source bytes go only to stdin, never to the command or environment
    // Fixed Bun flags also block automatic installs, environment files and preloads
    return Bun.spawn([
      process.execPath,
      "--no-env-file",
      "--no-install",
      `--config=${fileURLToPath(new URL("./parser-bunfig.toml", import.meta.url))}`,
      fileURLToPath(childUrl),
    ], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {},
      stdin: new TextEncoder().encode(JSON.stringify(input)),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    throw new ParserProcessError("PARSE_FAILED");
  }
}

type ProcessResults = [
  PromiseSettledResult<number>,
  PromiseSettledResult<Uint8Array | null>,
  PromiseSettledResult<Uint8Array | null>,
];

function finish<T>(results: ProcessResults, failure: FailureCode | undefined, decode: (bytes: Uint8Array) => T): T {
  if (failure) throw new ParserProcessError(failure);
  const [exit, output, errors] = results;
  if (exit.status !== "fulfilled" || exit.value !== 0 || output.status !== "fulfilled" || !output.value ||
      errors.status !== "fulfilled" || !errors.value) throw new ParserProcessError("PARSE_FAILED");
  return decode(output.value);
}

function startChild<T>(childUrl: URL, input: unknown, timeoutMs: number, decode: (bytes: Uint8Array) => T) {
  const child = launch(childUrl, input);
  let failure: FailureCode | undefined;
  const fail = (code: FailureCode) => {
    if (failure) return;
    failure = code;
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // The child may have already exited
    }
  };
  const timer = setTimeout(() => fail("PARSE_TIMEOUT"), timeoutMs);
  // Drain both pipes while the process runs, then wait for its actual exit
  const done = Promise.allSettled([
    child.exited.catch((error: unknown) => { fail("PARSE_FAILED"); throw error; }),
    readOutput(child.stdout, maxOutputBytes, () => fail("PARSE_FAILED")),
    readOutput(child.stderr, maxErrorBytes, () => fail("PARSE_FAILED")),
  ]).then((results) => finish(results, failure, decode)).finally(() => clearTimeout(timer));
  return { cancel: () => fail("PARSE_FAILED"), done };
}

function createSingleFlightProcess<TInput, TResult>(childUrl: URL, timeoutMs: number, decode: (bytes: Uint8Array) => TResult) {
  let active: ReturnType<typeof startChild<TResult>> | undefined;
  let stopped = false;

  return {
    async run(input: TInput): Promise<TResult> {
      if (stopped || active) throw new ParserProcessError("PARSE_FAILED");
      const task = startChild(childUrl, input, timeoutMs, decode);
      active = task;
      try {
        return await task.done;
      } finally {
        // Capacity returns only after exit and both pipes have closed
        active = undefined;
      }
    },
    async stop(): Promise<void> {
      stopped = true;
      const task = active;
      if (!task) return;
      task.cancel();
      // Shutdown waits for the same cleanup as a regular inspection
      await task.done.catch(() => {});
    },
  };
}

export function createParserProcess(childUrl: URL, timeoutMs: number) {
  const runner = createSingleFlightProcess<{ text: string }, SourceFacts>(childUrl, timeoutMs, decodeReply);
  return { parse: (text: string) => runner.run({ text }), stop: runner.stop };
}

export function createPlanProcess(timeoutMs: number) {
  const runner = createSingleFlightProcess<PlanRequest, PlanResult>(
    new URL("./plan-child.ts", import.meta.url),
    timeoutMs,
    (bytes) => {
      try {
        const reply = planReplySchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown);
        return reply as PlanResult;
      } catch {
        throw new ParserProcessError("PARSE_FAILED");
      }
    },
  );
  return { plan: runner.run, stop: runner.stop };
}
