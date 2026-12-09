import { createScratch } from "../../scratch-cleanup";
import { compilerHeaders } from "../../../../tools/capture/llvm-observer/source";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";

// Locate host tools without changing the pinned compiler versions
function tool(name: string): string {
  const path = Bun.which(name);
  if (!path) throw new Error(`Missing ${name} in PATH`);
  return path;
}

export function compilerTools() {
  return { clang: tool("clang"), opt: tool("opt"), llvmConfig: tool("llvm-config"), cxx: tool("clang++") };
}

// Shares one warm compiler cache across CLI captures while keeping run state isolated


let processCache: string | undefined;

export function sharedTestCache(): string {
  const configured = process.env["WITNESS_TEST_CACHE"]?.trim();
  if (configured) return configured;
  processCache ??= createScratch("wl-test-cache-");
  return processCache;
}

// Reuses compiler artifacts for trusted local test programs
// Keeps guest builds independent from the host test cache


const artifacts = new Map<string, Promise<string>>();
let fallback: Promise<string> | undefined;

function cacheRoot(): string {
  const xdg = process.env["XDG_CACHE_HOME"];
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache"), "witnesslane", "observer");
}

function hashInputs(parts: readonly (string | Buffer)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    const bytes = typeof part === "string" ? Buffer.from(part) : part;
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(bytes.length));
    hash.update(length);
    hash.update(bytes);
  }
  return hash.digest("hex");
}

async function privateDirectory(path: string, create: boolean): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  const uid = process.geteuid?.();
  if (uid === undefined) return false;
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  // A shared sticky parent is safe only when the system owns it
  for (const part of ["", ...absolute.slice(root.length).split(sep).filter(Boolean)]) {
    if (part) current = join(current, part);
    try {
      if (create && part) {
        try { await mkdir(current, { mode: 0o700 }); }
        catch (error) {
          if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
        }
      }
      const info = await lstat(current);
      if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0) ||
          ((info.mode & 0o022) !== 0 && !(info.uid === 0 && (info.mode & 0o1000) !== 0))) return false;
    } catch { return false; }
  }
  const info = await lstat(absolute);
  return info.uid === uid && (info.mode & 0o077) === 0;
}

async function privateFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    // Links and files owned by another user are never executable cache hits
    return info.isFile() && info.uid === process.geteuid?.() && info.nlink === 1 && (info.mode & 0o077) === 0;
  } catch { return false; }
}

async function localRoot(): Promise<string> {
  fallback ??= (async () => {
    const root = createScratch("wl-test-observer-");
    if (!(await privateDirectory(root, false))) {
      await rm(root, { recursive: true, force: true });
      throw new Error("Temporary observer cache is not private");
    }
    return root;
  })();
  return fallback;
}

async function cachedArtifact(key: string, name: string, build: (output: string) => void, requestedRoot: string): Promise<string> {
  const root = await privateDirectory(requestedRoot, true) ? requestedRoot : await localRoot();
  const id = `${root}\0${key}\0${name}`;
  const existing = artifacts.get(id);
  if (existing) {
    const path = await existing;
    if (await privateFile(path)) return path;
    artifacts.delete(id);
  }
  const task = (async () => {
    const directory = join(root, key);
    if (!(await privateDirectory(directory, true))) throw new Error("Observer cache bucket is not private");
    const artifact = join(directory, name);
    if (await privateFile(artifact)) return artifact;
    const temporary = join(directory, `.${name}.${process.pid}.${randomUUID()}`);
    try {
      build(temporary);
      await chmod(temporary, 0o700);
      // A finished file replaces the entry in one step across concurrent processes
      await rename(temporary, artifact);
      return artifact;
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  })();
  artifacts.set(id, task);
  try { return await task; } catch (error) { artifacts.delete(id); throw error; }
}

interface PluginTools { cxx: string; llvmConfig: string }

export async function cachedPlugin(tools: PluginTools, options: { root?: string; source?: string } = {}): Promise<string> {
  const config = spawnSync(tools.llvmConfig, ["--version", "--cxxflags"],
    { encoding: "utf8", timeout: 30_000 });
  if (config.status !== 0) throw new Error(`llvm-config failed: ${config.stderr}`);
  const version = spawnSync(tools.cxx, ["--version"], { encoding: "utf8", timeout: 30_000 });
  if (version.status !== 0) throw new Error(`clang++ --version failed: ${version.stderr}`);
  const [llvmVersion, ...flags] = config.stdout.trim().split(/\s+/);
  if (llvmVersion !== "23.1.5" || flags.length === 0) throw new Error("LLVM compiler observer requires LLVM 23.1.5");
  const source = options.source ?? resolve("tools/capture/llvm-observer");
  const pass = join(source, "pass.cpp");
  const fixedFlags = ["-fPIC", "-shared"];
  const prefixOption = "-ffile-prefix-map";
  const prefix = `${prefixOption}=${source}=.`;
  const keyWork = await mkdtemp(join(await localRoot(), "key-"));
  let preprocessed: Buffer;
  try {
    const output = join(keyWork, "preprocessed");
    // Active transitive headers affect the key even when LLVM keeps its version
    const result = spawnSync(tools.cxx, [...fixedFlags, pass, "-o", output, ...flags, prefix, "-E", "-P"],
      { encoding: "utf8", timeout: 30_000 });
    if (result.status !== 0) throw new Error(`Observer preprocessing failed: ${result.stderr}`);
    preprocessed = await readFile(output);
  } finally { await rm(keyWork, { recursive: true, force: true }); }
  const key = hashInputs(["ts-observer-plugin-v3", ...fixedFlags, `${prefixOption}=<source>=.`,
    await readFile(pass), ...await Promise.all(compilerHeaders.map((name) => readFile(join(source, name)))), preprocessed,
    tools.cxx, await readFile(tools.cxx), version.stdout, config.stdout,
    ...["PATH", "LD_LIBRARY_PATH", "LD_PRELOAD", "LIBRARY_PATH", "COMPILER_PATH", "GCC_EXEC_PREFIX", "SDKROOT"]
      .map((name) => `${name}=${process.env[name] ?? ""}`)]);
  return cachedArtifact(key, "observer.so", (output) => {
    const build = spawnSync(tools.cxx, [...fixedFlags, pass, "-o", output, ...flags, prefix],
      { encoding: "utf8", timeout: 120_000 });
    if (build.status !== 0) throw new Error(`Observer plugin build failed: ${build.stderr}`);
  }, options.root ?? cacheRoot());
}

export async function cachedRustMutexDriver(compilerSysroot: string): Promise<string | undefined> {
  const rustc = join(compilerSysroot, "bin", "rustc");
  const version = spawnSync(rustc, ["-Vv"], { encoding: "utf8", timeout: 30_000 });
  if (version.status !== 0) return undefined;
  const source = resolve("tools/capture/llvm-observer");
  const libraryPath = [join(compilerSysroot, "lib"),
    join(compilerSysroot, "lib/rustlib/x86_64-unknown-linux-gnu/lib"), process.env["LD_LIBRARY_PATH"]].filter(Boolean).join(":");
  const flags = ["--edition=2024", "-Dwarnings", "-C", "prefer-dynamic", `-Lnative=${join(compilerSysroot, "lib")}`];
  const key = hashInputs(["ts-rust-mutex-driver-v3", ...flags,
    ...await Promise.all(rustResolverAssets.map(([path]) => readFile(path))),
    await readFile("native/generic/check.rs"),
    rustc, await readFile(rustc), version.stdout, compilerSysroot, libraryPath, process.env["PATH"] ?? "",
    process.env["LD_PRELOAD"] ?? ""]);
  return cachedArtifact(key, "rust-mutex-sites", (output) => {
    const build = spawnSync(rustc, [...flags, join(source, "rust/mutex-sites.rs"), "-o", output],
    { encoding: "utf8", timeout: 120_000, env: { ...process.env, LD_LIBRARY_PATH: libraryPath } });
    if (build.status !== 0) throw new Error(`Rust mutex driver build failed: ${build.stderr}`);
  }, cacheRoot());
}

// Keeps the standalone resolver and its sibling modules together in capture fixtures

export const rustResolverAssets = [
  ["tools/capture/llvm-observer/rust/mutex-sites.rs", "rust-mutex-sites.rs"],
  ["tools/capture/llvm-observer/rust/mutex-sites/calls.rs", "rust-mutex-sites-calls.rs"],
  ["tools/capture/llvm-observer/rust/mutex-sites/operations.rs", "rust-mutex-sites-operations.rs"],
  ["tools/capture/llvm-observer/rust/mutex-sites/custody.rs", "rust-mutex-sites-custody.rs"],
  ["tools/capture/llvm-observer/rust/mutex-sites/inventory.rs", "rust-mutex-sites-inventory.rs"],
  ["tools/capture/llvm-observer/rust/pthread-custody.rs", "rust-pthread-custody.rs"],
  ["tools/capture/llvm-observer/rust/pthread-custody/hir.rs", "rust-pthread-custody-hir.rs"],
  ["tools/capture/llvm-observer/rust/pthread-custody/operations.rs", "rust-pthread-custody-operations.rs"],
  ["tools/capture/llvm-observer/rust/pthread-custody/storage.rs", "rust-pthread-custody-storage.rs"],
  ["tools/capture/llvm-observer/rust/pthread-custody/checks.rs", "rust-pthread-custody-checks.rs"],
  ["tools/capture/llvm-observer/rust/pthread-custody/lifecycle.rs", "rust-pthread-custody-lifecycle.rs"],
  ["tools/capture/llvm-observer/rust/pthread-qsort.rs", "rust-pthread-qsort.rs"],
  ["tools/capture/llvm-observer/rust/pthread-uses.rs", "rust-pthread-uses.rs"],
  ["tools/capture/llvm-observer/rust/pthread-uses/type_content.rs", "rust-pthread-uses-type-content.rs"],
  ["tools/capture/llvm-observer/rust/pthread-uses/calls.rs", "rust-pthread-uses-calls.rs"],
] as const;
