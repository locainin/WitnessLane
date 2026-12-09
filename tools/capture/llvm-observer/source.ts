// Builds the recorded source from the observer and its compiled headers

import { dirname, join } from "node:path";
import { COMPILER_PASS_BYTES, COMPILER_SOURCE_BYTES } from "../../../src/core/source/input";
import { readBoundedFile } from "../files";

export const compilerHeaders = [
  "threads/rust-mutex.h", "heap/model.h", "threads/sync.h",
  "process/provider.h", "process/targets.h", "threads/profile.h",
  "heap/pointer-proof.h", "threads/handoffs.h", "threads/mixed-custody.h",
  "process/recorder.h", "heap/transfers.h", "heap/analysis.h", "process/mixed.h",
  "pass/context.h", "pass/process-boundaries.h", "pass/heap-instrument.h", "pass/instruction-instrument.h",
] as const;

export const bridgeHeaders = [
  "bridge/shadow.h", "bridge/quarantine.h", "bridge/heap-hooks.h",
  "bridge/wrap-alloc.h", "bridge/memory-events.h",
] as const;

export async function compilerPassSource(pass: string, readHeader: (name: (typeof compilerHeaders)[number]) => Promise<string>): Promise<string> {
  for (const name of compilerHeaders) {
    const include = `#include "${name}"`;
    const first = pass.indexOf(include);
    if (first < 0 || first !== pass.lastIndexOf(include)) throw new Error(`Expected one compiler include for ${name}`);
    pass = pass.slice(0, first) + await readHeader(name) + pass.slice(first + include.length);
  }
  if (Buffer.byteLength(pass) > COMPILER_PASS_BYTES) throw new Error("Compiler observer source exceeds its limit");
  return pass;
}

export async function compilerBridgeSource(bridge: string, readHeader: (name: (typeof bridgeHeaders)[number]) => Promise<string>): Promise<string> {
  for (const name of bridgeHeaders) {
    const include = `#include "${name}"`;
    const first = bridge.indexOf(include);
    if (first < 0 || first !== bridge.lastIndexOf(include)) throw new Error(`Expected one bridge include for ${name}`);
    bridge = bridge.slice(0, first) + await readHeader(name) + bridge.slice(first + include.length);
  }
  if (Buffer.byteLength(bridge) > COMPILER_SOURCE_BYTES) throw new Error("Observer bridge source exceeds its limit");
  return bridge;
}

export async function readCompilerPassSource(path: string): Promise<string> {
  // Read the files beside the compiled translation unit, including in a staged build
  return compilerPassSource(await readBoundedFile(path, COMPILER_PASS_BYTES),
    (name) => readBoundedFile(join(dirname(path), name), COMPILER_SOURCE_BYTES));
}

export async function readCompilerBridgeSource(path: string): Promise<string> {
  return compilerBridgeSource(await readBoundedFile(path, COMPILER_SOURCE_BYTES),
    (name) => readBoundedFile(join(dirname(path), name), COMPILER_SOURCE_BYTES));
}
