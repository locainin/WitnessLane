// Own temporary test caches until the runner or standalone process ends

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories = new Set<string>();

export function createScratch(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.add(directory);
  return directory;
}

export function cleanupScratch(): void {
  const errors: unknown[] = [];
  for (const directory of directories) {
    try {
      rmSync(directory, { recursive: true, force: true });
      directories.delete(directory);
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Could not remove temporary test caches");
}

// Bun's standalone process dispatches exit even though its test runner does not
process.once("exit", cleanupScratch);
