// Guest request validation, isolated environment setup, and serial output draining

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { z } from "zod";
import { CapturePlanSchema, maxCaptureRequestBytes } from "../../src/core/capture";
import { maxCaptureArchiveBytes } from "../../src/core/capture/options";
import { maxBuildEvidenceBytes } from "../../src/core/capture/build-evidence";
import type { ObservationProfile } from "../../src/core/capture/options";
import { dlopen, read } from "bun:ffi";
import { constants as osConstants } from "node:os";
import { getSystemErrorName } from "node:util";

const requestSchema = z.strictObject({ runId: z.string().uuid(), plan: CapturePlanSchema,
  archiveBytes: z.number().int().nonnegative().max(maxCaptureArchiveBytes).optional(),
  buildEvidence: z.strictObject({ purpose: z.literal("release"), budgetBytes: z.number().int().min(1).max(maxBuildEvidenceBytes) }).optional() });

export async function readGuestRequest(path: string): Promise<z.infer<typeof requestSchema>> {
  const request = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await request.stat();
    if (!stat.isFile() || stat.size > maxCaptureRequestBytes) throw new Error("Invalid capture request");
    const input: unknown = JSON.parse(await request.readFile("utf8"));
    const parsed = requestSchema.parse(input);
    if (parsed.runId !== parsed.plan.runId) throw new Error("Invalid run identity");
    const requested = parsed.plan.captureOptions?.archiveBytes ?? 0;
    if ((parsed.archiveBytes ?? 0) > requested) throw new Error("Invalid capture archive allocation");
    return parsed;
  } finally { await request.close(); }
}

export function guestEnvironment(scratch: string, profile: ObservationProfile | undefined) {
  return {
    PATH: "/usr/bin:/bin", LD_LIBRARY_PATH: `${profile === "observe-tsan" ? "/opt/rust-tsan" : "/opt/rust-observe"}/lib:/usr/lib`,
    HOME: scratch, TMPDIR: scratch, LANG: "C", CC: "cc", RUSTC: "rustc", OPT_LEVEL: "0", RUST_BACKTRACE: "0",
    ...(profile === "observe-tsan" ? { TSAN_OPTIONS: "symbolize=1:external_symbolizer_path=/usr/bin/llvm-symbolizer:exitcode=66:halt_on_error=0:detect_deadlocks=0:report_mutex_bugs=0" } : {}),
  };
}

export function tsanHaltOnError(options: string | undefined): boolean | undefined {
  let value: boolean | undefined;
  for (const option of options?.split(":") ?? []) {
    if (!option.startsWith("halt_on_error=")) continue;
    const setting = option.slice("halt_on_error=".length);
    value = setting === "0" ? false : setting === "1" ? true : undefined;
  }
  return value;
}

export function retryInterruptedDrain(attempt: () => number, lastError: () => number): void {
  for (;;) {
    if (attempt() === 0) return;
    const error = lastError();
    // An interrupt does not mean the terminal finished sending
    if (error === osConstants.errno.EINTR) continue;
    throw new Error("Unable to drain guest serial output: " + getSystemErrorName(-error));
  }
}

export function drainSerial(fd: number): void {
  const libc = dlopen("libc.so.6", {
    tcdrain: { args: ["i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  try {
    const error = libc.symbols.__errno_location();
    if (error === null) throw new Error("Unable to read serial drain error");
    retryInterruptedDrain(() => libc.symbols.tcdrain(fd), () => read.i32(error));
  } finally { libc.close(); }
}

export async function finishSerialResult(write: () => Promise<void>, drain: () => void): Promise<void> {
  await write();
  // The stream callback does not wait for the terminal transmit queue
  drain();
}
