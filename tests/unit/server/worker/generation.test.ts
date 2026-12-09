// What: Tests worker generation store, activation, and candidate verification (Generation activation, Generation store, Candidate verification).
// Why: Protects the src/server/worker/generation/activate, src/server/worker/generation/store, src/server/worker/generation/verify-candidate invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activateWorkerGeneration } from "../../../../src/server/worker/generation/activate";
import { WorkerGenerationError, createWorkerGenerationStore, observerHeaders } from "../../../../src/server/worker/generation/store";
import { verifyWorkerCandidate } from "../../../../src/server/worker/generation/verify-candidate";
import { rustResolverAssets } from "../../../fixtures/tools/observer/cache";
import { copyWorkerRecipe, hash, workerFixture, writeActive, writeGeneration, writePriorActive } from "../../../fixtures/server/worker";

describe("Generation activation", () => {
  const job = "0bcfbbca-0d8c-4acf-9e2f-1f8b52e0a62a";
  const recipe = readFileSync(new URL("../../../../tools/worker/provision.py", import.meta.url), "utf8");

  test("Activation preserves previous generation and refuses damaged or colliding candidates", async () => {
    const { root, cache } = workerFixture();
    try {
      const old = writeActive(cache, "old");
      copyWorkerRecipe(root);
      const candidate = writeGeneration(join(cache, "staging", job, "candidate"), "new", recipe);
      await activateWorkerGeneration(root, cache, job, candidate.id);
      const store = createWorkerGenerationStore(cache);
      expect(store.activeGeneration().id).toBe(candidate.id);
      expect(store.generationById(old.id).id).toBe(old.id);
      expect(readFileSync(join(cache, "active"), "utf8")).toBe(`${candidate.id}\n`);

      const job2 = "1bcfbbca-0d8c-4acf-9e2f-1f8b52e0a62a";
      const bad = writeGeneration(join(cache, "staging", job2, "candidate"), "tampered", recipe);
      writeFileSync(join(cache, "staging", job2, "candidate", "guest.cpio.gz"), "tampered");
      await expect(activateWorkerGeneration(root, cache, job2, bad.id)).rejects.toThrow();
      expect(store.activeGeneration().id).toBe(candidate.id);

      const job3 = "2bcfbbca-0d8c-4acf-9e2f-1f8b52e0a62a";
      const dupe = writeGeneration(join(cache, "staging", job3, "candidate"), "dupe", recipe);
      const occupied = join(cache, "generations", dupe.id);
      mkdirSync(occupied, { recursive: true });
      writeFileSync(join(occupied, "kernel"), "other");
      await expect(activateWorkerGeneration(root, cache, job3, dupe.id)).rejects.toThrow();
      expect(readFileSync(join(occupied, "kernel"), "utf8")).toBe("other");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Generation store", () => {
  const sampleRecipeHash = "a".repeat(64);

  function republish(cache: string, generation: ReturnType<typeof writeActive>) {
    const content = JSON.stringify(generation.manifest);
    writeFileSync(join(generation.directory, "manifest.json"), content);
    const id = hash(content);
    renameSync(generation.directory, join(cache, "generations", id));
    writeFileSync(join(cache, "active"), `${id}\n`);
    return id;
  }

  test("Reads active and historical generations and rejects flat, malformed, or symlinked caches", () => {
    const { root, cache } = workerFixture();
    try {
      const flat = writeGeneration(cache, "old");
      const store = createWorkerGenerationStore(cache);
      expect(() => store.activeGeneration()).toThrow(WorkerGenerationError);
      expect(() => store.generationById(flat.id)).toThrow(WorkerGenerationError);

      const prior = writePriorActive(cache, "historical");
      expect(store.activeGeneration().id).toBe(prior.id);

      for (const pointer of ["../escape\n", `${"a".repeat(64)}\nextra`, `${"b".repeat(64)}\n`]) {
        writeFileSync(join(cache, "active"), pointer);
        expect(() => store.activeGeneration()).toThrow(WorkerGenerationError);
      }

      expect(() => store.generationById("../escape")).toThrow(WorkerGenerationError);
      expect(() => store.candidateGeneration("abcdefff-0000-1000-8000-000000000000", "a".repeat(64))).toThrow(WorkerGenerationError);

      const active = writeActive(cache, "valid");
      const alias = join(root, "alias");
      symlinkSync(join(root, ".local-runs"), alias);
      expect(() => createWorkerGenerationStore(join(alias, "worker")).activeGeneration()).toThrow(WorkerGenerationError);

      writeFileSync(join(active.directory, "manifest.json"), "x".repeat(256 * 1024 + 1));
      expect(() => store.activeGeneration()).toThrow(WorkerGenerationError);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Requires observer, runtime, linker audit, and libc build ID assets", () => {
    for (const missing of [
      "native/generic/check.rs",
      "tools/capture/llvm-observer/pass.cpp",
      "tools/capture/llvm-observer/threads/mixed-custody.h",
      "native/recorder/transport.c",
      "native/recorder/libc-build-id.h",
      "src/linker_audit/elf.rs",
      "linkerAuditSha256",
    ]) {
      const { root, cache } = workerFixture();
      try {
        const generation = writeActive(cache, "current");
        Object.assign(generation.manifest, { recipeSha256: sampleRecipeHash });
        if (missing.includes("/")) delete (generation.manifest.sources as Record<string, string>)[missing];
        else delete (generation.manifest as Record<string, unknown>)[missing];
        republish(cache, generation);
        expect(() => createWorkerGenerationStore(cache).activeGeneration()).toThrow(WorkerGenerationError);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  test("Validates guest provider platform identity", () => {
    const source = "tools/capture/llvm-observer/process-provider-effects.json";
    for (const change of ["none", "missing-platform", "wrong-summary", "bad-libc", "missing-loader"] as const) {
      const { root, cache } = workerFixture();
      try {
        const generation = writeActive(cache, "provider");
        const summary = hash("reviewed provider summary");
        generation.manifest.sources[source] = summary;
        const platform = { libcSha256: "a".repeat(64), libcBuildId: "b".repeat(40),
          loaderSha256: "d".repeat(64), loaderBuildId: "e".repeat(40), processEffectsSha256: summary };
        Object.assign(generation.manifest, { recipeSha256: sampleRecipeHash, platform });
        if (change === "missing-platform") delete (generation.manifest as Record<string, unknown>)["platform"];
        if (change === "wrong-summary") platform.processEffectsSha256 = "c".repeat(64);
        if (change === "bad-libc") platform.libcSha256 = "wrong";
        if (change === "missing-loader") Reflect.deleteProperty(platform, "loaderSha256");
        republish(cache, generation);
        if (change === "none") expect(() => createWorkerGenerationStore(cache).activeGeneration()).not.toThrow();
        else expect(() => createWorkerGenerationStore(cache).activeGeneration()).toThrow(WorkerGenerationError);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
});

describe("Candidate verification", () => {
  test("Verifies valid candidates and rejects drifted or missing resolver/linker/provider assets", async () => {
    const { root, cache } = workerFixture();
    try {
      writeActive(cache, "candidate");
      copyWorkerRecipe(root);
      const generation = createWorkerGenerationStore(cache).activeGeneration();
      const sources = { ...generation.manifest.sources };
      const extra = [...new Set([...observerHeaders.slice(0, 2), rustResolverAssets[0]![0]])];
      for (const name of extra) {
        mkdirSync(join(root, name, ".."), { recursive: true });
        writeFileSync(join(root, name), `source:${name}`);
        sources[name] = hash(`source:${name}`);
      }
      const candidate = { ...generation, manifest: { ...generation.manifest, sources } };
      await verifyWorkerCandidate(root, candidate, new AbortController().signal);

      writeFileSync(join(root, "src/linker_audit/elf.rs"), "changed ELF parser");
      await expect(verifyWorkerCandidate(root, candidate, new AbortController().signal))
        .rejects.toMatchObject({ code: "SOURCE_CHANGED" });
      writeFileSync(join(root, "src/linker_audit/elf.rs"), "source:src/linker_audit/elf.rs");

      for (const drop of ["tools/capture/llvm-observer/process/provider.h", "native/worker/process-owner.c", "src/bin/wl-linker-audit.rs"]) {
        const incomplete = { ...sources };
        delete incomplete[drop];
        await expect(verifyWorkerCandidate(root, { ...candidate, manifest: { ...candidate.manifest, sources: incomplete } },
          new AbortController().signal)).rejects.toMatchObject({ code: "PROTOCOL_INCOMPATIBLE" });
      }

      const noPlatform = { ...candidate.manifest };
      Reflect.deleteProperty(noPlatform, "platform");
      await expect(verifyWorkerCandidate(root, { ...candidate, manifest: noPlatform }, new AbortController().signal))
        .rejects.toMatchObject({ code: "PROTOCOL_INCOMPATIBLE" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
