// Builds the browser assets used by the local viewer
// Bundles the frontend entry point and copies static files
// Stops when the browser build reports a failure

import { mkdir, copyFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildStyles } from "../tools/build-styles";

const root = new URL("../", import.meta.url);
const output = new URL("dist/", root);
await mkdir(output, { recursive: true });

// Bundle only browser code; parser WASM and source files stay on the server
for (const [entry, name] of [["main.ts", "app.js"], ["review/analysis-worker.ts", "analysis-worker.js"]] as const) {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(new URL(`src/web/${entry}`, root))],
    outdir: fileURLToPath(output),
    naming: name,
    target: "browser",
    format: name === "app.js" ? "esm" : "iife",
    minify: true,
  });
  if (!result.success) throw new AggregateError(result.logs, `Browser build failed for ${entry}`);
}
await copyFile(new URL("src/web/index.html", root), new URL("index.html", output));
await writeFile(new URL("styles.css", output), await buildStyles());
await copyFile(new URL("src/web/theme-init.js", root), new URL("theme-init.js", output));
console.log("Browser assets built in dist/");
