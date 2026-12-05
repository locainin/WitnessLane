// Capture run context and validated source-plan execution

import type { RawStream } from "./io/streams";
import type { BuildEvidenceStream } from "./build/evidence-stream";
import type { ProcessOwnerConfig } from "./process-owner";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CapturePlanSchema, type CapturePhase, type CapturePlan, type CaptureWorkerResult, type SourceCapturePlan } from "../../src/core/capture";
import { planSource } from "../standalone/plan";
import { canonicalize } from "../../src/core/source/input";
import { sha256 } from "../../src/core/trace";
import { UnsupportedCapture } from "./source-edits";
import { BuildFailure } from "./build/command";
import { stopAll } from "./supervisor";
import { runGenericPlan } from "./generic/run";

export interface RunContext {
  root: string;
  scratch: string;
  output: string;
  env: NodeJS.ProcessEnv;
  prefix: readonly string[];
  guest?: boolean;
  owner?: ProcessOwnerConfig | undefined;
  signal: AbortSignal;
  onPhase: (phase: CapturePhase) => void;
  rawStream?: RawStream | undefined;
  buildEvidence?: BuildEvidenceStream | undefined;
}

function sameRange(a: { start: number; end: number } | null, b: { start: number; end: number } | null): boolean {
  return a === null ? b === null : b !== null && a.start === b.start && a.end === b.end;
}

async function checkSourcePlan(plan: SourceCapturePlan): Promise<void> {
  const foreign = plan.host === "c" ? "rust" : "c";
  const range = plan.unitRanges[foreign];
  const result = await planSource({ source: plan.submittedText, inspectionId: plan.inspectionId, runId: plan.runId,
    selection: range ? `region:${foreign}:${range.start}:${range.end}` : "none" });
  if (!result.ok) throw new Error("Invalid source units");
  const expected = result.plan;
  if (plan.host !== expected.host || plan.units.c !== expected.units.c || plan.units.rust !== expected.units.rust ||
      !sameRange(plan.unitRanges.c, expected.unitRanges.c) || !sameRange(plan.unitRanges.rust, expected.unitRanges.rust)) {
    throw new Error("Invalid source units");
  }
}

async function checkedPlan(value: unknown): Promise<CapturePlan> {
  const plan = CapturePlanSchema.parse(value);
  if (canonicalize(plan.submittedText) !== plan.canonicalText || await sha256(plan.canonicalText) !== plan.sourceHash) throw new Error("Invalid source identity");
  await checkSourcePlan(plan);
  return plan;
}

type Stage = "preparing" | "compiling" | "recording" | "validating";

function stagedContext(context: RunContext, state: { stage: Stage }): RunContext {
  return { ...context, onPhase: (phase) => {
    if (phase === "compiling" || phase === "recording" || phase === "validating") state.stage = phase;
    context.onPhase(phase);
  } };
}

function captureFailure(error: unknown, stage: Stage): CaptureWorkerResult {
  let problem: { code: string; message: string };
  if (error instanceof UnsupportedCapture) problem = { code: "UNSUPPORTED_SOURCE", message: error.message };
  else if (stage === "compiling") {
    const message = error instanceof BuildFailure && error.diagnostics ? `Compilation failed: ${error.diagnostics}` : "Compilation failed for this capture.";
    problem = { code: "BUILD_FAILED", message };
  } else if (stage === "validating") problem = { code: "INVALID_RECORDING", message: "The captured evidence could not be validated." };
  else problem = { code: "CAPTURE_FAILED", message: "The isolated capture could not be completed." };
  return { recording: null, outcome: { kind: "incomplete" }, error: problem };
}

export async function runPlan(value: unknown, context: RunContext): Promise<CaptureWorkerResult> {
  const state: { stage: Stage } = { stage: "preparing" };
  const interrupt = () => { stopAll(); };
  context.signal.addEventListener("abort", interrupt, { once: true });
  try {
    if (context.signal.aborted) return { recording: null, outcome: { kind: "canceled" }, error: null };
    const plan = await checkedPlan(value);
    const staged = stagedContext(context, state);
    return await runGenericPlan(plan, staged);
  } catch (error) {
    if (context.signal.aborted) {
      const partial = await readFile(join(context.output, "trace.json"), "utf8").catch(() => null);
      return { recording: partial, outcome: { kind: "canceled" }, error: null };
    }
    return captureFailure(error, state.stage);
  } finally {
    context.signal.removeEventListener("abort", interrupt);
  }
}
