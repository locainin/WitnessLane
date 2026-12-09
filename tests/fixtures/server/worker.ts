import { cpSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { rustResolverAssets } from "../tools/observer/cache";
import { linkerAuditSources, observerHeaders, processOwnerSources } from "../../../src/server/worker/generation/store";

// Build small guest archive fixtures
// Write the entries required by worker tests
// Avoid creating host device nodes
// Build small guest fixtures without creating device nodes on the host
export function archiveEntry(name: string, mode: number, bytes = Buffer.alloc(0), major = 0, minor = 0): Buffer {
  const filename = Buffer.from(`${name}\0`);
  const fields = [1, mode, 0, 0, 1, 0, bytes.length, 0, 0, major, minor, filename.length, 0];
  const header = Buffer.from(`070701${fields.map((item) => item.toString(16).padStart(8, "0")).join("")}`);
  return Buffer.concat([header, filename, Buffer.alloc((4 - (header.length + filename.length) % 4) % 4), bytes, Buffer.alloc((4 - bytes.length % 4) % 4)]);
}

// Copy the worker provisioning scripts into an isolated test root


export function copyWorkerRecipe(root: string): void {
  mkdirSync(join(root, "tools"), { recursive: true });
  cpSync(new URL("../../../tools/worker", import.meta.url), join(root, "tools/worker"), {
    recursive: true,
    filter: (source) => basename(source) !== "__pycache__" && basename(source) !== "guest-init.sh",
  });
}

// Build worker generation fixtures
// Create the files and identities needed by tests
// Preserve the worker manifest verification contract

export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const sourceText = (source: string) => `source:${source}`;

const sources = [
  "tools/capture/guest.ts", "tools/worker/guest-init.sh", "scripts/build.sh", "native/recorder/witness.c",
  "native/recorder/witness.h", "native/rust-runtime/witness.rs", "native/generic/witness-generic.h", "native/generic/locks.h",
  "native/recorder/transport.c", "native/recorder/transport.h",
  "native/recorder/libc-build-id.h",
  "native/recorder/witness-events.c", "native/recorder/witness-events-internal.h",
  "native/generic/locks.c", "native/generic/locks.rs", "native/generic/check.rs",
  "native/generic/lock-threads.c", "native/generic/lock-barriers.c", "native/generic/locks-internal.h",
  "tools/capture/llvm-observer/pass.cpp", "tools/capture/llvm-observer/native-bridge.c",
  "tools/capture/llvm-observer/process-provider-effects.json",
  "tools/capture/llvm-observer/threads/rust-mutex.h",
  ...observerHeaders,
  ...linkerAuditSources,
  ...processOwnerSources,
  ...rustResolverAssets.map(([source]) => source),
  "vendor/tree-sitter/tree-sitter-c.wasm", "vendor/tree-sitter/tree-sitter-rust.wasm",
  "node_modules/web-tree-sitter/web-tree-sitter.wasm",
];

export function workerFixture() {
  const root = mkdtempSync(join(tmpdir(), "witness-worker-generation-"));
  const cache = join(root, ".local-runs/worker");
  mkdirSync(cache, { recursive: true });
  for (const source of sources) {
    const path = join(root, source);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, sourceText(source));
  }
  return { root, cache };
}

export function writeGeneration(directory: string, name: string, recipe?: string, profiles?: readonly ("observe" | "observe-tsan")[]) {
  mkdirSync(directory, { recursive: true });
  const kernel = `kernel-${name}`;
  const image = `image-${name}`;
  const manifest = {
    format: 2, kernelSha256: hash(kernel), imageSha256: hash(image),
    sources: Object.fromEntries(sources.map((source) => [source, hash(sourceText(source))])),
    stdlib: profiles === undefined ? Object.fromEntries(Array.from({ length: 22 }, (_, index) => [`libcrate${index}-a1.rlib`, hash(String(index))])) : {},
    linkerAuditSha256: hash("audit"), linkerSha256: hash("linker"),
    platform: { libcSha256: hash("libc"), libcBuildId: "a".repeat(40), loaderSha256: hash("loader"), loaderBuildId: "b".repeat(40),
      processEffectsSha256: hash("source:tools/capture/llvm-observer/process-provider-effects.json") },
    cc: "clang", rustc: "nightly", bun: "bun", ...(recipe === undefined ? {} : { recipeSha256: hash(recipe) }),
    ...(profiles === undefined ? {} : { profiles, languages: ["c"] }),
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  writeFileSync(join(directory, "kernel"), kernel);
  writeFileSync(join(directory, "guest.cpio.gz"), image);
  writeFileSync(join(directory, "manifest.json"), bytes);
  return { id: hash(bytes), manifest };
}


// Publishes an owned test generation and updates its active pointer
export function writeActive(cache: string, name: string, recipe?: string, profiles?: readonly ("observe" | "observe-tsan")[]) {
  const draft = join(cache, "fixture-draft");
  const result = writeGeneration(draft, name, recipe, profiles);
  const generations = join(cache, "generations");
  mkdirSync(generations, { recursive: true });
  const directory = join(generations, result.id);
  renameSync(draft, directory);
  writeFileSync(join(cache, "active"), `${result.id}\n`);
  return { ...result, directory };
}

// Publish the manifest shape used before the mutex resolver existed
export function writePriorActive(cache: string, name: string) {
  const generation = writeActive(cache, name);
  delete generation.manifest.sources["tools/capture/llvm-observer/threads/rust-mutex.h"];
  delete generation.manifest.sources["tools/capture/llvm-observer/threads/mixed-custody.h"];
  for (const [source] of rustResolverAssets) delete generation.manifest.sources[source];
  const bytes = Buffer.from(`${JSON.stringify(generation.manifest)}\n`);
  writeFileSync(join(generation.directory, "manifest.json"), bytes);
  const id = hash(bytes);
  const directory = join(cache, "generations", id);
  renameSync(generation.directory, directory);
  writeFileSync(join(cache, "active"), `${id}\n`);
  return { id, directory, manifest: generation.manifest };
}
