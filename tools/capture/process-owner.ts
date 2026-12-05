// Owns the control channel and cgroup for a guest process

import { spawn, type ChildProcess } from "node:child_process";
import { lstat, mkdtemp, readFile, rmdir, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createControlPipe } from "../../src/server/worker/capture/control-pipe";

export interface ProcessOwnerConfig { executable: string; cgroupRoot: string }
export type OwnerExit = { code: number | null; signal: number | null };
type Command = "S" | "C" | "K" | "F";

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function encodedEnvironment(env: NodeJS.ProcessEnv): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!name || name.includes("=") || name.includes("\0") || value.includes("\0")) throw new Error("Invalid target environment");
    parts.push(`${name}=${value}\0`);
  }
  return Buffer.from(parts.join("")).toString("base64");
}

async function makeGroup(root: string): Promise<string> {
  const [info, filesystem] = await Promise.all([lstat(root), statfs(root)]);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || filesystem.type !== 0x63677270) {
    throw new Error("The worker cgroup is unavailable or not private");
  }
  const group = await mkdtemp(join(root, "capture-"));
  try {
    await writeFile(join(group, "cgroup.kill"), "1");
    if (!/^populated 0$/m.test(await readFile(join(group, "cgroup.events"), "utf8"))) throw new Error("The worker cgroup is not empty");
    return group;
  } catch (error) { await rmdir(group); throw error; }
}

async function killAndRemoveGroup(group: string): Promise<void> {
  const deadline = Date.now() + 2000;
  for (;;) {
    await writeFile(join(group, "cgroup.kill"), "1");
    if (/^populated 0$/m.test(await readFile(join(group, "cgroup.events"), "utf8"))) {
      try { await rmdir(group); return; }
      catch (error) {
        if (!["EBUSY", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    if (Date.now() >= deadline) throw new Error("The worker cgroup did not drain");
    await Bun.sleep(5);
  }
}

export class ProcessOwner {
  private readonly started = pending<{ pid: number | null; error: string | null }>();
  private readonly exited = pending<OwnerExit>();
  private readonly acknowledgements: { command: Command; result: ReturnType<typeof pending<boolean>> }[] = [];
  private buffer = "";
  private error: Error | null = null;
  private finishedCleanly = false;
  private state: "starting" | "running" | "exited" | "failed" | "finished" = "starting";
  private readers = 0;
  private released: ReturnType<typeof pending<void>> | null = null;
  private retired = false;

  private constructor(readonly child: ChildProcess, private readonly control: ReturnType<typeof createControlPipe>,
    private readonly group: string) {
    const status = (child.stdio as Array<NodeJS.ReadableStream | NodeJS.WritableStream | null | undefined>)[6];
    if (!status) throw new Error("The process owner status pipe is unavailable");
    status.on("data", (chunk: Buffer) => this.consume(chunk));
    status.on("error", () => this.fail(new Error("The process owner status pipe failed")));
    child.once("error", (error) => this.fail(error));
    status.once("close", () => {
      if (!this.finishedCleanly) this.fail(new Error("The process owner exited before cleanup"));
    });
  }

  static async start(config: ProcessOwnerConfig, prefix: readonly string[], command: string[], cwd: string,
    env: NodeJS.ProcessEnv, stdio: Array<number | "ignore" | "pipe">, signal?: AbortSignal): Promise<ProcessOwner> {
    const encoded = encodedEnvironment(env);
    const group = await makeGroup(config.cgroupRoot);
    if (signal?.aborted) { await rmdir(group); throw new Error("Capture interrupted before launch"); }
    let control: ReturnType<typeof createControlPipe>;
    try { control = createControlPipe(); }
    catch (error) { await rmdir(group); throw error; }
    try {
      stdio[5] = control.reader;
      stdio[6] = "pipe";
      const child = spawn(config.executable, [group, "5", "6", "--", ...prefix, "--target", ...command], {
        cwd, env: { PATH: "/usr/bin:/bin", LANG: "C", WL_OWNER_ENV: encoded }, stdio,
      });
      return new ProcessOwner(child, control, group);
    } catch (error) {
      control.close();
      await killAndRemoveGroup(group);
      throw error;
    } finally { control.closeReader(); }
  }

  private consume(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end < 0) break;
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let match: RegExpMatchArray | null;
      if ((match = line.match(/^P ([1-9][0-9]*)$/))) {
        const pid = Number(match[1]);
        if (this.state !== "starting" || !Number.isSafeInteger(pid)) { this.fail(new Error("Invalid process identity")); return; }
        this.state = "running";
        this.started.resolve({ pid, error: null });
      } else if ((match = line.match(/^E ([1-9][0-9]*)$/))) {
        if (this.state !== "starting") { this.fail(new Error("Unexpected process launch failure")); return; }
        this.state = "failed";
        this.started.resolve({ pid: null, error: `Target launch failed (errno ${match[1]})` });
      } else if ((match = line.match(/^X (-|[0-9]+) (-|[0-9]+)$/))) {
        const code = match[1] === "-" ? null : Number(match[1]);
        const signal = match[2] === "-" ? null : Number(match[2]);
        if (this.state !== "running" || (code === null) === (signal === null) ||
            (code !== null && code > 255) || (signal !== null && (signal === 0 || signal > 64))) {
          this.fail(new Error("Invalid process exit")); return;
        }
        this.state = "exited";
        this.exited.resolve({ code, signal });
      } else if ((match = line.match(/^A ([SCK]) ([01])$/))) {
        const request = this.acknowledgements.shift();
        if (!request || request.command !== match[1]) { this.fail(new Error("Unexpected process owner response")); return; }
        request.result.resolve(match[2] === "1");
      } else if (line === "F") {
        const request = this.acknowledgements.shift();
        if (!request || request.command !== "F" || !["exited", "failed"].includes(this.state)) {
          this.fail(new Error("Unexpected process owner cleanup")); return;
        }
        this.state = "finished";
        this.finishedCleanly = true;
        request.result.resolve(true);
      } else { this.fail(new Error("Invalid process owner response")); return; }
    }
    if (this.buffer.length > 4096) this.fail(new Error("Invalid process owner response"));
  }

  private fail(error: Error): void {
    if (this.error) return;
    this.error = error;
    this.control.close();
    this.started.reject(error); this.exited.reject(error);
    for (const request of this.acknowledgements.splice(0)) request.result.reject(error);
  }

  startResult() { return this.started.promise; }
  exitResult() { return this.exited.promise; }

  retain(): () => void {
    if (this.retired) throw new Error("The process owner is retired");
    this.readers++;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (--this.readers === 0 && this.released) {
        const waiter = this.released;
        this.released = null;
        waiter.resolve();
      }
    };
  }

  private async waitForReaders(): Promise<void> {
    while (this.readers > 0) {
      this.released ??= pending<void>();
      await this.released.promise;
    }
  }

  async retire(): Promise<void> {
    // Retirement closes the lease gate before checking the current reader count
    this.retired = true;
    await this.waitForReaders();
  }

  request(command: Command): Promise<boolean> {
    if (this.error) return Promise.reject(this.error);
    if (this.retired && command !== "F") return Promise.reject(new Error("The process owner is retired"));
    if (this.state === "finished") return Promise.resolve(false);
    const result = pending<boolean>();
    this.acknowledgements.push({ command, result });
    if (!this.control.send(command)) this.fail(new Error("The process owner control pipe closed"));
    return result.promise;
  }

  async close(): Promise<void> {
    await this.retire();
    this.control.close();
    if (this.finishedCleanly) await rmdir(this.group);
    else await killAndRemoveGroup(this.group);
  }
}
