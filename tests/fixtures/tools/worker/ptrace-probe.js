import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync, readSync, statfsSync } from "node:fs";

const config = JSON.parse(readFileSync("/probe-config.json", "utf8"));
const env = { PATH: "/usr/bin:/bin", HOME: "/work", TMPDIR: "/work", LANG: "C", LD_LIBRARY_PATH: "/opt/rust-tsan/lib:/usr/lib" };
const args = (command) => [...config.prefix.slice(1), ...command];
const built = spawnSync(config.prefix[0], args(["/usr/bin/clang", "-std=c11", "-g", "/work/ptrace-target.c", "-o", "/work/ptrace-target"]),
  { cwd: "/work", env, encoding: "utf8", timeout: 20_000, maxBuffer: 1024 * 1024 });

function field(text, name) {
  return text.match(new RegExp(`^${name}:\\s*(\\S+)`, "m"))?.[1] ?? "";
}

async function inspect(nondumpable) {
  const child = spawn(config.prefix[0], args(["/work/ptrace-target", ...(nondumpable ? ["nondumpable"] : [])]),
    { cwd: "/work", env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  try {
    const chunk = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Target did not start")), 5000);
      child.stdout.once("data", (bytes) => { clearTimeout(timer); resolve(bytes); });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    const [address, dumpable] = chunk.toString().trim().split(" ");
    process.kill(child.pid, "SIGSTOP");
    let status = "";
    for (let count = 0; count < 100; count++) {
      status = readFileSync(`/proc/${child.pid}/status`, "utf8");
      if (field(status, "State") === "T") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const syscall = readFileSync(`/proc/${child.pid}/task/${child.pid}/syscall`, "utf8");
    const memory = Buffer.alloc(15);
    const fd = openSync(`/proc/${child.pid}/mem`, "r");
    try { readSync(fd, memory, 0, memory.length, Number(BigInt(address))); } finally { closeSync(fd); }
    return { dumpable: Number(dumpable), uid: Number(field(status, "Uid")), noNewPrivs: field(status, "NoNewPrivs"),
      capabilities: field(status, "CapEff"), state: field(status, "State"), syscall: syscall.trim(), memory: memory.toString() };
  } catch (error) {
    return { error: String(error) };
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}

const rootStatus = readFileSync("/proc/self/status", "utf8");
const ptrace = (BigInt(`0x${field(rootStatus, "CapEff")}`) & (1n << 19n)) !== 0n;
const scratch = statfsSync("/tmp");
const cases = built.status === 0 ? [await inspect(false), await inspect(true)] : [];
// Carry probe results in a current-format frame for the process-level check
const recording = JSON.stringify({ schemaVersion: 3, timeline: { runId: config.runId }, ptrace, scratchBytes: scratch.bsize * scratch.blocks,
  build: { status: built.status, stderr: built.stderr }, cases });
process.stdout.write(`WITNESS/1 ${JSON.stringify({ type: "result", runId: config.runId,
  result: { recording, outcome: { kind: "passed" }, error: null } })}\n`);
