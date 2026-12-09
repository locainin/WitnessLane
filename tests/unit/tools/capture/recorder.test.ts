// What: Tests shared capture recorder and failed check stream (Shared recorder, Failed check stream).
// Why: Protects the tools/capture/bundle, tools/capture/io/streams, tools/capture/supervisor invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { FailedCheckStream } from "../../../../tools/capture/bundle";
import { RawStream } from "../../../../tools/capture/io/streams";
import { run } from "../../../../tools/capture/supervisor";

const fixture = fileURLToPath(new URL("../../../fixtures/tools/capture/children/shared-recorder.ts", import.meta.url));
const mappingFixture = fileURLToPath(new URL("../../../fixtures/tools/capture/children/shared-map-failure.ts", import.meta.url));
const supported = test.skipIf(process.platform !== "linux" || process.arch !== "x64");

function archive() {
  const chunks: Buffer[] = [];
  const endings: Array<{ bytes: number; truncated: boolean }> = [];
  const stream = new RawStream(4096, async (_offset, data) => { chunks.push(Buffer.from(data)); },
    async (bytes, truncated) => { endings.push({ bytes, truncated }); });
  return { stream, chunks, endings };
}

describe("Shared recorder", () => {
  for (const sentinel of ["bigint", "nil", "rlimit"]) {
    supported(`Rejects ${sentinel} mapping/limit failure`, () => {
      const result = spawnSync(process.execPath, [mappingFixture, sentinel], { encoding: "utf8", timeout: 5000 });
      expect(result.status, result.stderr).toBe(0);
    });
  }

  supported("Streams complete shared records and preserves failed checks", async () => {
    const output = archive();
    const snapshots: string[] = [];
    const result = await run([process.execPath, fixture, "complete"], tmpdir(), process.env, 5000, 8, [],
      async (signal, observation) => {
        while (!signal.aborted) {
          const native = observation.native();
          if (native && snapshots.at(-1) !== native) snapshots.push(native);
          if (native.includes("second-native")) return false;
          await Bun.sleep(5);
        }
        return false;
      }, undefined, output.stream, undefined, { recorded: true });
    expect(result.execution).toMatchObject({ termination: "exited", code: "0" });
    expect(snapshots).toEqual(["first-native\n", "first-native\nsecond-native\n"]);
    expect(result.native).toBe("first-native\nsecond-native\n");
    expect(result.rawTruncated).toBe(true);
    const raw = Buffer.concat(output.chunks).toString();
    expect(raw).toContain("first-event\n");
    expect(output.endings).toEqual([{ bytes: Buffer.byteLength(raw), truncated: false }]);
    expect(result.failedChecks?.text).toContain('"kind":"check"');
  });

  supported("Waits for earlier committed slots and keeps stdio/sealed channels intact", async () => {
    const output = archive();
    const gap = await run([process.execPath, fixture, "gap"], tmpdir(), process.env, 5000, 1024, [],
      undefined, undefined, output.stream, undefined, { recorded: true });
    expect(gap).toMatchObject({ execution: { code: "0" }, raw: "first\nsecond\n", rawTruncated: false, nativeTruncated: false });

    const sealed = await run([process.execPath, fixture, "sealed"], tmpdir(), process.env, 5000, 1024, [],
      undefined, undefined, undefined, undefined, { recorded: true });
    expect(sealed).toMatchObject({ execution: { code: "0" }, raw: "sealed\n", native: "sealed\n" });

    const stdio = await run([process.execPath, fixture, "stdio"], tmpdir(), process.env, 5000, 1024, [],
      undefined, undefined, undefined, undefined, { recorded: true });
    expect(stdio).toMatchObject({ stdout: "output\n", stderr: "diagnostic\n", raw: "event\n" });
  });

  supported("Keeps interrupted or invalid boundaries and malformed ring states incomplete", async () => {
    const killed = archive();
    const res = await run([process.execPath, fixture, "boundary-kill"], tmpdir(), process.env, 5000, 1024, [],
      undefined, undefined, killed.stream, undefined, { recorded: true });
    expect(res.execution).toMatchObject({ termination: "signaled", signal: "SIGKILL" });
    expect(res).toMatchObject({ raw: "event-before\n", native: "native-before\n", rawTruncated: true, nativeTruncated: true });
    expect(killed.endings).toEqual([{ bytes: 13, truncated: true }]);

    for (const mode of ["invalid-boundary", "stalled-gap", "overflow", "invalid-header"]) {
      const out = archive();
      const r = await run([process.execPath, fixture, mode], tmpdir(), process.env, 5000, 1024, [],
        undefined, undefined, out.stream, undefined, { recorded: true });
      expect(r).toMatchObject({ rawTruncated: true, nativeTruncated: true });
      expect(out.endings).toEqual([{ bytes: 0, truncated: true }]);
    }
  });

  supported("Keeps prefix and whole failed checks after prefix-gap", async () => {
    const output = archive();
    const result = await run([process.execPath, fixture, "prefix-gap"], tmpdir(), process.env, 5000, 1024, [],
      undefined, undefined, output.stream, undefined, { recorded: true });
    const check = JSON.stringify({ kind: "check", site: "g-c-check-8", tid: "1", seq: "2", ns: "1",
      scope: "0", parent: "0", value: "0", extra: "1", observationOrder: "2" }) + "\n";
    const split = check.replace("g-c-check-8", "split-check");
    const prefix = "event-before\n" + split.slice(0, Math.floor(split.length / 2));
    expect(result).toMatchObject({ raw: prefix, native: "native-before\n", rawTruncated: true, nativeTruncated: true,
      failedChecks: { text: check.repeat(2), truncated: true } });
    expect(output.endings).toEqual([{ bytes: Buffer.byteLength(prefix), truncated: true }]);
  });
});

describe("Failed check stream", () => {
  const line = (seq: string, value: string, pid?: string) => Buffer.from(JSON.stringify({ kind: "check", site: "g-c-check-8",
    ...(pid !== undefined ? { pid } : {}), tid: "1", seq,
    ns: "1", scope: "0", parent: "0", value, extra: "1", observationOrder: seq }) + "\n");

  test("Collects failures across chunks, bounds retention, and prioritizes late checks", () => {
    const stream = new FailedCheckStream();
    const failed = line("3", "0", "17");
    const input = Buffer.concat([Buffer.from("x".repeat(800) + "\n"), line("2", "1", "17"), failed]);
    for (let start = 0; start < input.length; start += 11) stream.push(input.subarray(start, start + 11));
    expect(stream.snapshot(false)).toEqual({ text: failed.toString(), truncated: false });

    const prefix = Buffer.concat(Array.from({ length: 64 }, (_, i) => line(String(i + 1), "0")));
    const later = line("65", "0");
    const bounded = new FailedCheckStream(prefix.length);
    const bytes = Buffer.concat([prefix, later]);
    for (let start = 0; start < bytes.length; start += 7) bounded.push(bytes.subarray(start, start + 7));
    const channel = bounded.snapshot(false);
    const records = channel.text.trimEnd().split("\n").map((text) => JSON.parse(text) as { seq: string });
    expect(records).toHaveLength(64);
    expect([records[0]?.seq, records.at(-1)?.seq]).toEqual(["1", "65"]);
    expect(channel.truncated).toBe(true);
  });

  test("Marks malformed, duplicate-key, partial, and salvaged checks", () => {
    const malformed = new FailedCheckStream();
    malformed.push(Buffer.concat([Buffer.from('{"kind":"check","value":"0","extra":"1"}\n'), line("2", "1"), line("3", "0")]));
    expect(malformed.snapshot(false)).toEqual({ text: line("3", "0").toString(), truncated: true });

    const first = line("1", "0");
    const duplicate = line("2", "0").toString().replace('"value":"0"', '"\\u0076alue":"1","value":"0"');
    const dupStream = new FailedCheckStream();
    dupStream.push(Buffer.concat([first, Buffer.from(duplicate), line("3", "0")]));
    expect(dupStream.snapshot(false)).toEqual({ text: first.toString() + line("3", "0").toString(), truncated: true });

    const salvaged = new FailedCheckStream();
    const split = line("2", "0");
    const mid = Math.floor(split.length / 2);
    salvaged.push(split.subarray(0, mid));
    salvaged.salvage(split.subarray(mid));
    salvaged.salvage(line("3", "0"));
    expect(salvaged.snapshot(false)).toEqual({ text: line("3", "0").toString(), truncated: true });
  });
});
