// Provide helpers for isolated worker tests
// Check local prerequisites before guest execution
// Keep guest setup separate from test assertions

import { constants } from "node:fs";
import { appendFile, chmod, copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCaptureWorker } from "../../../../src/server/worker/capture/run";
import { runKvm } from "../../../../src/server/worker/capture/process";
import { createWorkerGenerationStore, WorkerGenerationError } from "../../../../src/server/worker/generation/store";
import { archiveEntry } from "../../server/worker";

export const workerTestRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const cache = join(workerTestRoot, ".local-runs/worker");
export const workerTestAvailable = Boolean(process.env["WITNESS_TSAN_IMAGE"]) || createCaptureWorker().available;

export function resolveWorkerTestFiles(directory = cache, overrides: NodeJS.ProcessEnv = process.env) {
  const image = overrides["WITNESS_TSAN_IMAGE"];
  const kernel = overrides["WITNESS_TSAN_KERNEL"];
  if (image !== undefined && kernel !== undefined) return { imageSource: image, kernel };
  try {
    const active = createWorkerGenerationStore(directory).activeGeneration();
    return { imageSource: image ?? active.image, kernel: kernel ?? active.kernel };
  } catch (error) {
    // An explicit image can still use the old kernel path before installation
    if (image !== undefined && error instanceof WorkerGenerationError && error.code === "WORKER_MISSING") {
      return { imageSource: image, kernel: join(directory, "kernel") };
    }
    throw error;
  }
}

// Published images are read-only; only the new private copy is made writable
export async function copyWorkerTestImage(source: string, destination: string): Promise<void> {
  await copyFile(source, destination, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  await chmod(destination, 0o600);
}

// Keep every diagnostic image and capacity lock private to its test
export async function runGuestProbe(runId: string, program: string, files: Buffer[], recursiveWork = false) {
  const dir = await mkdtemp(join(tmpdir(), "witness-kvm-probe-"));
  try {
    const { imageSource, kernel } = resolveWorkerTestFiles();
    const image = join(dir, "guest.cpio.gz");
    await copyWorkerTestImage(imageSource, image);
    const padding = Buffer.alloc((4 - (await stat(image)).size % 4) % 4);
    let init = (await readFile(join(workerTestRoot, "tools/worker/guest-init.sh"), "utf8"))
      .replace("/usr/bin/bun --no-env-file --no-install /app/guest.js", `/usr/bin/bun --no-env-file --no-install ${program}`);
    if (recursiveWork) init = init.replace("/bin/busybox chown 1000:1000 /work", "/bin/busybox chown -R 1000:1000 /work");
    await appendFile(image, Buffer.concat([padding, archiveEntry("init", 0o100755, Buffer.from(init)), ...files, archiveEntry("TRAILER!!!", 0)]));
    return await runKvm({ kernel, initrd: image, lock: join(dir, "lock"), runId,
      signal: new AbortController().signal, onPhase: () => {} });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
