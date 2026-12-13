// Assembles the browser stylesheet without changing its cascade
// Uses the same bytes for the server and offline viewer

import { readFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";

const directory = new URL("../src/web/styles/", import.meta.url);
const components = [
  "base.css",
  "welcome.css",
  "graph.css",
  "source-inspector.css",
  "replay.css",
  "thread-colors.css",
  "controls.css",
  "finding.css",
  "interaction.css",
  "workspace.css",
  "finding-evidence.css",
  "responsive.css",
] as const;

export async function buildStyles(): Promise<Buffer> {
  // Keep this order because later component rules can override earlier rules
  const parts = await Promise.all(components.map((name) => readFile(new URL(name, directory))));
  return Buffer.concat(parts);
}

if (import.meta.main) writeFileSync(1, await buildStyles());
