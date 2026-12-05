// Builds the staged units used by a capture
// Runs compiler commands through the bounded supervisor
// Retains tool versions and reports interrupted builds

import { basename } from "node:path";
import { run, publicResult, type RunResult } from "../supervisor";
import type { ProcessOwnerConfig } from "../process-owner";

export const timeoutBuild = 30_000;

export class BuildFailure extends Error {
  readonly diagnostics: string;
  constructor(message: string, stderr: string) {
    super(message);
    const clipped = stderr.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 320);
    const last = clipped.charCodeAt(clipped.length - 1);
    this.diagnostics = last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
  }
}
export interface BuildContext {
  root: string;
  scratch: string;
  env: NodeJS.ProcessEnv;
  host: "c" | "rust";
  builds: ReturnType<typeof publicResult>[];
  interrupted: () => string | null;
  prefix?: readonly string[];
  guest?: boolean;
  owner?: ProcessOwnerConfig | undefined;
  signal?: AbortSignal;
}

function successful(result: RunResult): boolean {
  return result.execution.termination === "exited" && result.execution.code === "0" && !result.stdoutTruncated && !result.stderrTruncated;
}

export function checkInterrupted(interrupted: () => string | null): void {
  const signal = interrupted();
  if (signal) throw new Error(`Capture interrupted by ${signal}`);
}

export async function buildCommand(context: BuildContext, command: string[]): Promise<RunResult> {
  const result = await run(command, context.root, context.env, timeoutBuild, 0, context.prefix, undefined, context.signal,
    undefined, undefined, { recorded: false, owner: context.owner });
  context.builds.push(publicResult(result));
  checkInterrupted(context.interrupted);
  if (!successful(result)) throw new BuildFailure(`Build failed: ${basename(command[0] ?? "")}`, result.stderr);
  return result;
}

