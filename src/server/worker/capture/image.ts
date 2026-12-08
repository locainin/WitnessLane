// Prepares the isolated worker image for one capture
// Copies verified worker files and appends the request archive
// Bounds file sizes and respects cancellation during preparation

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { WorkerGeneration } from "../generation/store";

async function regular(path: string, maximum: number): Promise<number> {
  const file = await lstat(path);
  if (!file.isFile() || file.size === 0 || file.size > maximum) throw new Error("Invalid worker file");
  return file.size;
}

export async function workerImageLimits(generation: WorkerGeneration): Promise<{ kernel: number; image: number }> {
  const [kernel, image] = await Promise.all([
    regular(generation.kernel, 64 * 1024 * 1024), regular(generation.image, 1024 * 1024 * 1024),
  ]);
  return { kernel, image };
}

async function writeAll(output: FileHandle, buffer: Buffer, length: number): Promise<void> {
  let written = 0;
  while (written < length) {
    const result = await output.write(buffer, written, length - written);
    if (result.bytesWritten === 0) throw new Error("Worker file copy stalled");
    written += result.bytesWritten;
  }
}

async function copyContents(input: FileHandle, output: FileHandle, size: number, maximum: number, signal: AbortSignal): Promise<string> {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const digest = createHash("sha256");
  let total = 0;
  while (true) {
    signal.throwIfAborted();
    const part = await input.read(buffer, 0, Math.min(buffer.length, maximum - total + 1), null);
    if (part.bytesRead === 0) break;
    total += part.bytesRead;
    if (total > maximum || total > size) throw new Error("Worker file changed while copying");
    digest.update(buffer.subarray(0, part.bytesRead));
    await writeAll(output, buffer, part.bytesRead);
  }
  if (total !== size) throw new Error("Worker file changed while copying");
  return digest.digest("hex");
}

async function copyBoundedHashed(source: string, destination: string, maximum: number, signal: AbortSignal): Promise<{ hash: string; size: number }> {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await input.stat();
    if (!info.isFile() || info.size === 0 || info.size > maximum) throw new Error("Invalid worker file");
    const output = await open(destination, "wx", 0o600);
    try { return { hash: await copyContents(input, output, info.size, maximum, signal), size: info.size }; }
    finally { await output.close(); }
  } finally { await input.close(); }
}

export async function prepareWorkerImage(scratch: string, request: Buffer, generation: WorkerGeneration, signal: AbortSignal,
  limits?: { kernel: number; image: number }) {
  const initrd = join(scratch, "initrd");
  const jobKernel = join(scratch, "kernel");
  await Promise.all([regular(generation.image, 1024 * 1024 * 1024), regular(generation.kernel, 64 * 1024 * 1024)]);
  // Hash the exact bytes written into the private copies QEMU will open
  const [kernelCopy, imageCopy] = await Promise.all([
    copyBoundedHashed(generation.kernel, jobKernel, limits?.kernel ?? 64 * 1024 * 1024, signal),
    copyBoundedHashed(generation.image, initrd, limits?.image ?? 1024 * 1024 * 1024, signal),
  ]);
  if (kernelCopy.hash !== generation.manifest.kernelSha256 || imageCopy.hash !== generation.manifest.imageSha256) return null;
  // The kernel requires the next archive to start on a four-byte boundary
  await appendFile(initrd, Buffer.concat([Buffer.alloc((4 - imageCopy.size % 4) % 4), request]));
  return { initrd, jobKernel };
}
