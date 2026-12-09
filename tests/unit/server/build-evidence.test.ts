// What: Tests server build evidence protocol and store (Build evidence protocol, Build evidence store).
// Why: Protects the src/server/build-evidence-store, src/server/raw-archive, src/server/worker/capture/protocol invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildEvidenceStore } from "../../../src/server/build-evidence-store";
import { RawArchive } from "../../../src/server/raw-archive";
import { GuestFrames } from "../../../src/server/worker/capture/protocol";

describe("Build evidence protocol", () => {
  const runId = "68c0746d-4d48-48f5-b495-16658a07ae98";
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const frame = (value: object) => Buffer.from(`WITNESS/1 ${JSON.stringify({ runId, ...value })}\n`);
  const result = { recording: JSON.stringify({ schemaVersion: 3, timeline: { runId } }), outcome: { kind: "passed" as const }, error: null };

  test("Receives verified build bundle independently of raw archive", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-frames-"));
    const store = new BuildEvidenceStore(root, runId, 64);
    const raw = new RawArchive(root, 64);
    try {
      const parser = new GuestFrames(runId, () => {}, { limit: raw.limit,
        append: (bytes) => raw.append(bytes), finish: (truncated) => raw.finish(truncated) }, store);
      const hash = digest("manifest");
      const events = '{"event":1}\n{"event":2}\n';
      parser.push(frame({ type: "phase", phase: "compiling" }));
      parser.push(frame({ type: "build-input", name: `blobs/${hash}`, size: 8, offset: 0, data: Buffer.from("manifest").toString("base64") }));
      parser.push(frame({ type: "build-end", entries: 1, bytes: 8, truncated: false, manifest: hash }));
      parser.push(frame({ type: "phase", phase: "recording" }));
      parser.push(frame({ type: "raw", offset: 0, data: Buffer.from(events).toString("base64") }));
      parser.push(frame({ type: "raw-end", bytes: Buffer.byteLength(events), truncated: false }));
      parser.push(frame({ type: "result", result }));
      await Promise.all([store.flush(), raw.flush()]);
      expect(parser.finish()).toEqual(result);
      expect(Buffer.from((await raw.page(0, 64)).data, "base64").toString()).toBe(events);
      expect(raw.info().sha256).toBe(digest(events));
      expect(store.info()).toMatchObject({ runId, entries: 1, bytes: 8, truncated: false, manifest: hash });
    } finally { raw.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("Rejects malformed, disabled, stale, and unterminated build frames", () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-frames-"));
    try {
      const hash = digest("abc");
      for (const bad of [
        { type: "build-input", name: "../escape", size: 3, offset: 0, data: "YWJj" },
        { type: "build-input", name: `blobs/${hash}`, size: 3, offset: 1, data: "YWJj" },
        { type: "build-input", name: `blobs/${hash}`, size: 3, offset: 0, data: "YWJj!" },
        { type: "build-input", name: `blobs/${hash}`, size: 65, offset: 0, data: "YWJj" },
        { type: "build-end", entries: 1, bytes: 1, truncated: false, manifest: hash },
        { type: "phase", phase: "recording" },
        { type: "result", result: { recording: null, outcome: { kind: "incomplete" }, error: null } },
      ]) {
        const store = new BuildEvidenceStore(root, runId, 64);
        try {
          const parser = new GuestFrames(runId, () => {}, undefined, store);
          parser.push(frame({ type: "phase", phase: "compiling" }));
          expect(() => parser.push(frame(bad))).toThrow();
        } finally { store.close(); }
      }
      const staleStore = new BuildEvidenceStore(root, runId, 64);
      try {
        const parser = new GuestFrames(runId, () => {}, undefined, staleStore);
        parser.push(frame({ type: "phase", phase: "compiling" }));
        expect(() => parser.push(Buffer.from(`WITNESS/1 ${JSON.stringify({ type: "build-end", runId: crypto.randomUUID(),
          entries: 0, bytes: 0, truncated: true, manifest: null })}\n`))).toThrow();
      } finally { staleStore.close(); }
      const disabled = new GuestFrames(runId, () => {});
      disabled.push(frame({ type: "phase", phase: "compiling" }));
      expect(() => disabled.push(frame({ type: "build-input", name: `blobs/${hash}`, size: 3, offset: 0, data: "YWJj" }))).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Poisons parser and store after an invalid hash", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-frames-"));
    const store = new BuildEvidenceStore(root, runId, 64);
    try {
      const parser = new GuestFrames(runId, () => {}, undefined, store);
      const hash = digest("abc");
      parser.push(frame({ type: "phase", phase: "compiling" }));
      expect(() => parser.push(frame({ type: "build-input", name: `blobs/${hash}`, size: 3, offset: 0, data: "eHl6" }))).toThrow();
      expect(() => parser.push(frame({ type: "build-end", entries: 1, bytes: 3, truncated: false, manifest: hash }))).toThrow();
      expect(() => store.finish(1, 3, false, hash)).toThrow();
      await expect(store.flush()).rejects.toThrow();
      expect(() => parser.finish()).toThrow();
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("Accepts an explicit ending before compilation fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-frames-"));
    const store = new BuildEvidenceStore(root, runId, 64);
    try {
      const parser = new GuestFrames(runId, () => {}, undefined, store);
      const failed = { recording: null, outcome: { kind: "incomplete" as const }, error: null };
      parser.push(frame({ type: "build-end", entries: 0, bytes: 0, truncated: true, manifest: null }));
      parser.push(frame({ type: "result", result: failed }));
      await store.flush();
      expect(parser.finish()).toEqual(failed);
      expect(store.info()).toMatchObject({ entries: 0, bytes: 0, truncated: true });
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Build evidence store", () => {
  const runId = "68c0746d-4d48-48f5-b495-16658a07ae98";
  const name = (text: string) => `blobs/${createHash("sha256").update(text).digest("hex")}`;

  test("Stores verified private blobs and pages slices", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-evidence-"));
    const store = new BuildEvidenceStore(root, runId, 32);
    try {
      const first = name("hello");
      const second = name("world");
      store.append(first, 5, 0, Buffer.from("he"));
      store.append(first, 5, 2, Buffer.from("llo"));
      store.append(second, 5, 0, Buffer.from("world"));
      store.finish(2, 10, false, first.slice(6));
      await store.flush();
      expect(store.info()).toMatchObject({ runId, bytes: 10, truncated: false, manifest: first.slice(6), entries: 2 });
      const directory = store.location();
      expect(statSync(directory).mode & 0o077).toBe(0);
      expect(readdirSync(directory).sort()).toEqual(["blobs", "index.json"]);
      expect(Buffer.from((await store.page(second, 1, 3)).data, "base64").toString()).toBe("orl");
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("Rejects invalid blob histories", () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-evidence-"));
    try {
      for (const action of [
        (store: BuildEvidenceStore) => store.append("../escape", 1, 0, Buffer.from("x")),
        (store: BuildEvidenceStore) => store.append(name("x"), 1, 1, Buffer.from("x")),
        (store: BuildEvidenceStore) => store.append(name("x"), 1, 0, Buffer.from("y")),
        (store: BuildEvidenceStore) => store.append(name("long"), 20, 0, Buffer.from("long")),
        (store: BuildEvidenceStore) => { store.append(name("x"), 1, 0, Buffer.from("x")); store.append(name("x"), 1, 0, Buffer.from("x")); },
        (store: BuildEvidenceStore) => { store.append(name("abc"), 3, 0, Buffer.from("a")); store.finish(1, 1, false, null); },
      ]) {
        const store = new BuildEvidenceStore(root, runId, 8);
        try { expect(() => action(store)).toThrow(); } finally { store.close(); }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Retains partial bundles as truncated and waits for active reads on close", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-evidence-"));
    const partial = new BuildEvidenceStore(root, runId, 16);
    const full = new BuildEvidenceStore(root, runId, 16);
    try {
      partial.append(name("abc"), 3, 0, Buffer.from("a"));
      partial.finish(1, 1, true, null);
      expect(() => partial.info()).toThrow();
      await partial.flush();
      expect(partial.info()).toMatchObject({ bytes: 1, truncated: true, manifest: null });
      partial.close();
      await expect(partial.page(name("abc"), 0, 1)).rejects.toThrow();

      full.append(name("evidence"), 8, 0, Buffer.from("evidence"));
      full.finish(1, 8, false, name("evidence").slice(6));
      await full.flush();
      const directory = full.location();
      const page = full.page(name("evidence"), 0, 8);
      full.close();
      expect(existsSync(directory)).toBe(true);
      expect(Buffer.from((await page).data, "base64").toString()).toBe("evidence");
      expect(existsSync(directory)).toBe(false);
    } finally { partial.close(); full.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("Rejects writes that would consume the disk reserve", async () => {
    const root = mkdtempSync(join(tmpdir(), "wl-build-evidence-"));
    const store = new BuildEvidenceStore(root, runId, 16, 1n << 63n);
    try {
      store.append(name("evidence"), 8, 0, Buffer.from("evidence"));
      store.finish(1, 8, false, name("evidence").slice(6));
      await expect(store.flush()).rejects.toThrow();
      expect(() => store.location()).toThrow();
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
