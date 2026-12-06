// Converts one older recording into a current evidence envelope
// Reads a bounded regular file without following symbolic links
// Creates a separate output and keeps the input unchanged

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { convertRecording } from "../src/core/recording/conversion";
import { MAX_RECORDING_BYTES } from "../src/core/recording/input";

async function readInput(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_RECORDING_BYTES) throw new Error("Input must be a regular file no larger than 8 MiB");
    const bytes = Buffer.alloc(MAX_RECORDING_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const result = await file.read(bytes, size, bytes.length - size, size);
      if (result.bytesRead === 0) break;
      size += result.bytesRead;
    }
    if (size > MAX_RECORDING_BYTES) throw new Error("Input exceeds 8 MiB");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally { await file.close(); }
}

async function run(): Promise<void> {
  const [source, destination, extra] = process.argv.slice(2);
  if (!source || !destination || extra !== undefined) throw new Error("Usage: bun scripts/convert-recording.ts INPUT OUTPUT");
  const result = await convertRecording(await readInput(source));
  const output = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await output.writeFile(result, "utf8"); }
  finally { await output.close(); }
}

try { await run(); }
catch (error) {
  console.error(error instanceof Error ? error.message : "Recording conversion failed");
  process.exitCode = 1;
}
