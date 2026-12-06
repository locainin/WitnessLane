// Extracts the foreign source unit from a mixed source file
// Uses the shared planner to identify source regions
// Writes the selected unit for the local build script

import { extname } from "node:path";
import { planSource } from "../tools/standalone/plan";

const [source, output, extra] = Bun.argv.slice(2);
if (!source || !output || extra !== undefined) {
  console.error("Expected a source file and an output path");
  process.exit(2);
}

try {
  const host = extname(source) === ".c" ? "c" : extname(source) === ".rs" ? "rust" : null;
  if (!host) throw new Error("Expected a .c or .rs source file");
  const result = await planSource({ source: await Bun.file(source).text(),
    runId: crypto.randomUUID(), inspectionId: crypto.randomUUID() });
  if (!result.ok) throw new Error(result.message);
  if (result.plan.host !== host) throw new Error("Detected entry point does not match the file extension");
  const foreign = host === "c" ? "rust" : "c";
  await Bun.write(output, result.plan.units[foreign]);
} catch (error) {
  console.error(`Could not extract embedded source: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
