// Checks local tools needed by the mixed-language samples
// Reports platform and compiler availability with version output
// Checks both Bun runtimes against the supported profile

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { machine, platform } from "node:os";
import { compatibleBunVersion } from "../src/core/versions/bun";

const manifest: { packageManager?: string } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const tools = [
  { name: "bun", label: "Bun" },
  { name: "rustc", label: "Rust" },
  { name: "cc", label: "C compiler" },
  { name: "timeout", label: "Timeout" },
] as const;

let healthy = true;
const pinnedBun = manifest.packageManager?.startsWith("bun@") ? manifest.packageManager.slice(4) : "";
if (!compatibleBunVersion(pinnedBun)) {
  console.error("bun: packageManager must name a supported stable Bun release");
  healthy = false;
}
console.log(`Running Bun: ${Bun.version}`);
if (!compatibleBunVersion(Bun.version)) {
  console.error("running bun: requires stable Bun 1.4.4 or later in the 1.4 series");
  healthy = false;
}
console.log(`Platform: ${platform()} ${machine()}`);
if (platform() !== "linux") {
  console.error("platform: native fixtures require Linux");
  healthy = false;
}

for (const tool of tools) {
  // Version probes use fixed arguments and never compile source
  const result = spawnSync(tool.name, ["--version"], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 64 * 1024,
    timeout: 5_000,
  });
  if (result.error) {
    const reason = "code" in result.error && result.error.code === "ENOENT"
      ? "missing; install it or add it to PATH"
      : result.error.message;
    console.error(`${tool.name}: ${reason}`);
    healthy = false;
    continue;
  }
  if (result.status !== 0) {
    console.error(`${tool.name}: version check failed (${result.signal ?? result.status})`);
    healthy = false;
    continue;
  }

  const version = result.stdout.split(/\r?\n/, 1)[0]?.trim();
  if (!version) {
    console.error(`${tool.name}: version output is empty`);
    healthy = false;
    continue;
  }
  console.log(`${tool.label}: ${version}`);

  // The PATH command can use another stable patch in the same runtime series
  if (tool.name === "bun" && !compatibleBunVersion(version)) {
    console.error("bun: requires stable Bun 1.4.4 or later in the 1.4 series");
    healthy = false;
  }

  // Rust 2024 needs Rust 1.85 or a later release
  if (tool.name === "rustc") {
    const parsed = /^rustc (\d+)\.(\d+)\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?=\s|$)/.exec(version);
    if (!parsed || Number(parsed[1]) < 1 || (Number(parsed[1]) === 1 && Number(parsed[2]) < 85)) {
      console.error("rustc: requires Rust 1.85 or later");
      healthy = false;
    }
  }
  if (tool.name === "timeout" && !version.startsWith("timeout (GNU coreutils) ")) {
    console.error("timeout: requires GNU coreutils");
    healthy = false;
  }
}

if (!healthy) process.exitCode = 1;
