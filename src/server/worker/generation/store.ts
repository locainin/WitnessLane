// Reads and validates installed worker generations
// Checks generation manifests and required file identities
// Keeps the active worker separate from staged candidates

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { isUuidV4 } from "../../runtime-utils";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const observerHeaders = Object.freeze([
  "heap/model.h", "threads/sync.h", "process/provider.h", "process/targets.h",
  "threads/profile.h", "heap/pointer-proof.h", "threads/handoffs.h", "threads/mixed-custody.h",
  "process/recorder.h", "heap/transfers.h", "heap/analysis.h", "process/mixed.h",
  "pass/context.h", "pass/process-boundaries.h", "pass/heap-instrument.h", "pass/instruction-instrument.h",
  "bridge/shadow.h", "bridge/quarantine.h", "bridge/heap-hooks.h", "bridge/wrap-alloc.h", "bridge/memory-events.h"]
  .map((name) => `tools/capture/llvm-observer/${name}`));
export const processProviderSource = "tools/capture/llvm-observer/process-provider-effects.json";
export const processOwnerSources = ["native/worker/process-owner.c", "native/worker/process-owner-launch.c",
  "native/worker/process-owner.h"] as const;
export const linkerAuditSources = ["Cargo.toml", "Cargo.lock", "build.rs", "src/lib.rs", "src/private.rs", "src/bin/wl-linker-audit.rs",
  "native/loader-audit/observer.c",
  "src/linker_audit/mod.rs", "src/linker_audit/archive.rs", "src/linker_audit/inputs.rs", "src/linker_audit/elf.rs", "tsconfig.build.json"] as const;
const currentRecorderSources = ["native/recorder/transport.c", "native/recorder/transport.h", "native/recorder/libc-build-id.h",
  "native/recorder/witness-events.c", "native/recorder/witness-events-internal.h",
  "native/generic/lock-threads.c", "native/generic/lock-barriers.c", "native/generic/locks-internal.h"];
// These files are loaded by the guest at runtime rather than imported by Bun
const requiredSources = [
  "tools/capture/guest.ts", "tools/worker/guest-init.sh", "scripts/build.sh", "native/recorder/witness.c",
  "native/recorder/witness.h", "native/rust-runtime/witness.rs", "native/generic/witness-generic.h", "native/generic/locks.h",
  "native/generic/locks.c", "native/generic/locks.rs", "native/generic/check.rs",
  "tools/capture/llvm-observer/pass.cpp", "tools/capture/llvm-observer/native-bridge.c",
  "vendor/tree-sitter/tree-sitter-c.wasm", "vendor/tree-sitter/tree-sitter-rust.wasm",
  "node_modules/web-tree-sitter/web-tree-sitter.wasm",
];
const mutexResolverSources = [
  "tools/capture/llvm-observer/threads/rust-mutex.h", "tools/capture/llvm-observer/rust/mutex-sites.rs",
];
const manifestSchema = z.strictObject({
  format: z.literal(2), kernelSha256: hash, imageSha256: hash,
  sources: z.record(z.string().min(1).max(1024), hash),
  stdlib: z.record(z.string().regex(/^lib[a-z0-9_]+-[a-f0-9]+\.rlib$/), hash),
  cc: z.string().max(512), rustc: z.string().max(512), bun: z.string().max(128),
  linkerAuditSha256: hash.optional(), linkerSha256: hash.optional(),
  platform: z.strictObject({ libcSha256: hash, libcBuildId: z.string().regex(/^[a-f0-9]{32,128}$/),
    loaderSha256: hash.optional(), loaderBuildId: z.string().regex(/^[a-f0-9]{32,128}$/).optional(), processEffectsSha256: hash }).optional(),
  recipeSha256: hash.optional(),
  rustMutexResolver: z.boolean().optional(),
  profiles: z.array(z.enum(["observe", "observe-tsan"])).min(1).max(2)
    .refine((profiles) => new Set(profiles).size === profiles.length).optional(),
  languages: z.array(z.enum(["c", "rust"])).min(1).max(2)
    .refine((languages) => new Set(languages).size === languages.length && languages.includes("c")).optional(),
  observeStdlib: z.record(z.string().regex(/^lib[a-z0-9_]+-[a-f0-9]+\.rlib$/), hash).optional(),
});
export type WorkerManifest = z.infer<typeof manifestSchema>;

export function supportsWorkerProfile(manifest: Pick<WorkerManifest, "profiles">,
  profile: "observe" | "observe-tsan"): boolean {
  return manifest.profiles?.includes(profile) ?? false;
}

export function supportsWorkerLanguage(manifest: Pick<WorkerManifest, "languages">,
  language: "c" | "rust"): boolean {
  return (manifest.languages ?? ["c", "rust"]).includes(language);
}

export interface WorkerGeneration {
  readonly id: string;
  readonly manifest: WorkerManifest;
  readonly kernel: string;
  readonly image: string;
}

export class WorkerGenerationError extends Error {
  constructor(readonly code: "WORKER_MISSING" | "PROTOCOL_INCOMPATIBLE", message: string) { super(message); }
}

function missing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function directory(path: string): void {
  try {
    if (!lstatSync(path).isDirectory()) throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker generation directory is not a directory.");
  } catch (error) {
    if (error instanceof WorkerGenerationError) throw error;
    throw new WorkerGenerationError(missing(error) ? "WORKER_MISSING" : "PROTOCOL_INCOMPATIBLE", "Worker generation directory is unavailable.");
  }
}

function cacheDirectory(cache: string): void {
  directory(dirname(cache));
  directory(cache);
}

function readMetadata(fd: number, size: number): Buffer {
  const bytes = Buffer.alloc(size + 1);
  let used = 0;
  while (used < bytes.length) {
    const count = readSync(fd, bytes, used, bytes.length - used, null);
    if (count === 0) break;
    used += count;
  }
  if (used !== size) throw new Error("File changed during read");
  return bytes.subarray(0, used);
}

function regularBytes(path: string, maximum: number): Buffer {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size <= 0 || info.size > maximum) throw new Error("Invalid size or type");
    return readMetadata(fd, info.size);
  } catch (error) {
    throw new WorkerGenerationError(missing(error) ? "WORKER_MISSING" : "PROTOCOL_INCOMPATIBLE", "Worker metadata is unavailable or invalid.");
  } finally { if (fd !== undefined) closeSync(fd); }
}

function manifest(bytes: Buffer): WorkerManifest {
  try {
    const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const parsed = manifestSchema.parse(input);
    const legacy = parsed.profiles === undefined;
    const rust = supportsWorkerLanguage(parsed, "rust");
    const ordinary = Object.keys(parsed.observeStdlib ?? {});
    const companion = legacy || parsed.profiles?.includes("observe-tsan");
    if (Object.keys(parsed.sources).length > 2048 || requiredSources.some((source) => !Object.hasOwn(parsed.sources, source)) ||
        (parsed.rustMutexResolver !== undefined && mutexResolverSources.some((source) => !Object.hasOwn(parsed.sources, source))) ||
        (parsed.recipeSha256 !== undefined &&
          (observerHeaders.some((source) => !Object.hasOwn(parsed.sources, source)) ||
           currentRecorderSources.some((source) => !Object.hasOwn(parsed.sources, source)) ||
           processOwnerSources.some((source) => !Object.hasOwn(parsed.sources, source)) ||
           !parsed.linkerAuditSha256 || !parsed.linkerSha256 ||
           linkerAuditSources.some((source) => !Object.hasOwn(parsed.sources, source)) ||
           !parsed.platform?.loaderSha256 || !parsed.platform.loaderBuildId)) ||
        (parsed.platform && !!parsed.platform.loaderSha256 !== !!parsed.platform.loaderBuildId) ||
        (parsed.platform && parsed.sources[processProviderSource] !== parsed.platform.processEffectsSha256) ||
        (companion && rust ? Object.keys(parsed.stdlib).length !== 22 : Object.keys(parsed.stdlib).length !== 0) ||
        (!legacy && rust && (ordinary.length < 20 || ordinary.length > 40 ||
          ["core", "alloc", "std"].some((name) => ordinary.filter((item) => item.startsWith(`lib${name}-`)).length !== 1)))) {
      throw new Error("Incomplete manifest");
    }
    Object.freeze(parsed.sources);
    Object.freeze(parsed.stdlib);
    if (parsed.observeStdlib) Object.freeze(parsed.observeStdlib);
    if (parsed.platform) Object.freeze(parsed.platform);
    if (parsed.profiles) Object.freeze(parsed.profiles);
    if (parsed.languages) Object.freeze(parsed.languages);
    return Object.freeze(parsed);
  } catch {
    throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker manifest is incompatible or invalid.");
  }
}

function generation(directoryPath: string, expected: string): WorkerGeneration {
  directory(directoryPath);
  const bytes = regularBytes(join(directoryPath, "manifest.json"), 256 * 1024);
  const id = createHash("sha256").update(bytes).digest("hex");
  if (id !== expected) throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker generation identity does not match its manifest.");
  return Object.freeze({ id, manifest: manifest(bytes), kernel: join(directoryPath, "kernel"), image: join(directoryPath, "guest.cpio.gz") });
}

function validId(value: string): boolean { return /^[a-f0-9]{64}$/.test(value); }

function activeId(cache: string): string | null {
  const path = join(cache, "active");
  try { lstatSync(path); } catch (error) {
    if (missing(error)) return null;
    throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker active pointer is unavailable.");
  }
  const text = regularBytes(path, 65).toString("utf8");
  if (!/^[a-f0-9]{64}\n$/.test(text)) throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker active pointer is invalid.");
  return text.slice(0, 64);
}

function published(cache: string, id: string): WorkerGeneration {
  const generations = join(cache, "generations");
  directory(generations);
  const path = join(generations, id);
  directory(path);
  try { return generation(path, id); } catch (error) {
    if (error instanceof WorkerGenerationError && error.code === "WORKER_MISSING") {
      throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker generation is incomplete.");
    }
    throw error;
  }
}

function activeGeneration(cache: string): WorkerGeneration {
  cacheDirectory(cache);
  const id = activeId(cache);
  if (id === null) throw new WorkerGenerationError("WORKER_MISSING", "No active worker generation is installed.");
  try { return published(cache, id); } catch (error) {
    if (error instanceof WorkerGenerationError && error.code === "WORKER_MISSING") {
      throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Active worker generation is unavailable.");
    }
    throw error;
  }
}

function generationById(cache: string, id: string): WorkerGeneration {
  if (!validId(id)) throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker generation ID is invalid.");
  cacheDirectory(cache);
  return published(cache, id);
}

function candidateGeneration(cache: string, jobId: string, id: string): WorkerGeneration {
  if (!isUuidV4(jobId) || !validId(id)) {
    throw new WorkerGenerationError("PROTOCOL_INCOMPATIBLE", "Worker candidate identity is invalid.");
  }
  cacheDirectory(cache);
  const staging = join(cache, "staging");
  directory(staging);
  const job = join(staging, jobId);
  directory(job);
  return generation(join(job, "candidate"), id);
}

export function createWorkerGenerationStore(cache: string) {
  return {
    activeGeneration: () => activeGeneration(cache),
    generationById: (id: string) => generationById(cache, id),
    candidateGeneration: (jobId: string, id: string) => candidateGeneration(cache, jobId, id),
  };
}
