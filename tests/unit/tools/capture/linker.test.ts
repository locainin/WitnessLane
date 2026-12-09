// What: Tests linker archive inspection and archive member verification.
// Why: Protects link-time archive tamper-detection and member verification invariants.
// Expected: Valid archives and members verify; tampered, bitcode, or malformed inputs fail closed.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLinkerArchive } from "../../../../tools/capture/linker/archive";
import { inspectArchiveMembers, verifyMapArchiveMembers } from "../../../../tools/capture/linker/members";
import { changeTarHeader, linkerArchive, objectArchive } from "../../../fixtures/tools/capture/linker-archive";

describe("Linker archive", () => {
  const entries = [["reproduce/response.txt", "--hash-style=gnu\n"], ["reproduce/version.txt", "LLD 23.1.5\n"],
    ["reproduce/work/main.o", "object"], ["reproduce/lib/libc.so", "library"]] as const;
  const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

  test("Derives frozen archive and member identities", () => {
    const archive = linkerArchive(entries);
    const receipt = inspectLinkerArchive(archive);
    expect(receipt).toEqual({ sha256: digest(archive), response: "--hash-style=gnu\n", unclassified: [], archives: [],
      scripts: [{ path: "/work/main.o", text: "object" }, { path: "/lib/libc.so", text: "library" }], inputs: [
        { path: "/work/main.o", sha256: digest("object") }, { path: "/lib/libc.so", sha256: digest("library") },
      ] });
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.inputs)).toBe(true);

    const object = objectArchive("member.o/", Buffer.from("object"));
    const withLib = linkerArchive([...entries.slice(0, 2), ["reproduce/work/lib.a", object]]);
    expect(inspectLinkerArchive(withLib).archives).toEqual([{ path: "/work/lib.a", sha256: digest(object),
      members: [{ name: "member.o", sha256: digest("object") }] }]);
  });

  test("Rejects ambiguous, traversal, GNU-ld, shared-memory, and structurally damaged archives", () => {
    const archive = linkerArchive(entries);
    const damagedHeader = Buffer.from(archive); damagedHeader[0] = damagedHeader[0]! ^ 1;
    const damagedTrailer = Buffer.from(archive); damagedTrailer[damagedTrailer.length - 1] = 1;
    const nonRegular = Buffer.from(archive); changeTarHeader(nonRegular, 0, 156, Buffer.from("2"));
    const hiddenName = linkerArchive(entries); changeTarHeader(hiddenName, 0, "reproduce/response.txt".length + 1, Buffer.from("x"));
    const dataPadding = linkerArchive(entries); dataPadding[512 + entries[0][1].length] = 1;
    const prefixTraversal = linkerArchive(entries);
    prefixTraversal.fill(0, 4 * 512, 4 * 512 + 100);
    changeTarHeader(prefixTraversal, 4 * 512, 0, Buffer.from("main.o"));
    changeTarHeader(prefixTraversal, 4 * 512, 345, Buffer.from("reproduce/work/.."));
    const shared = new Uint8Array(new SharedArrayBuffer(archive.length)); shared.set(archive);

    for (const invalid of [
      damagedHeader, damagedTrailer, nonRegular, hiddenName, dataPadding, prefixTraversal, shared, Buffer.alloc(0),
      linkerArchive([...entries, ["reproduce/work/main.o", "other"]]),
      linkerArchive([...entries, ["reproduce/work/../evil.o", "evil"]]),
      linkerArchive(entries.filter(([name]) => !name.endsWith("version.txt"))),
      linkerArchive([["reproduce/response.txt", "--hash-style=gnu\n"],
        ["reproduce/version.txt", "GNU ld (GNU Binutils) 2.44\n"], ["reproduce/work/main.o", "object"]]),
    ]) {
      expect(() => inspectLinkerArchive(invalid)).toThrow();
    }
  });

  test("Rejects LLVM bitcode, thin archives, and fat-LTO objects while accepting normal ELF objects", () => {
    const bitcode = Buffer.from([0x42, 0x43, 0xc0, 0xde]);
    for (const object of [bitcode, Buffer.from([0xde, 0xc0, 0x17, 0x0b]), "!<thin>\n",
      objectArchive("member.o/", bitcode), Buffer.from("!<arch>\ninvalid")]) {
      expect(() => inspectLinkerArchive(linkerArchive([...entries.slice(0, 2), ["reproduce/work/main.o", object]]))).toThrow();
    }

    const directory = mkdtempSync(join(tmpdir(), "wl-fat-lto-"));
    try {
      writeFileSync(join(directory, "fat.c"), 'const char name[] = ".llvm.lto"; int helper(void) { return 1; }\n');
      expect(Bun.spawnSync(["clang", "-flto=full", "-ffat-lto-objects", "-c", "fat.c", "-o", "fat.o"], { cwd: directory }).exitCode).toBe(0);
      const fatObj = readFileSync(join(directory, "fat.o"));
      expect(() => inspectLinkerArchive(linkerArchive([...entries.slice(0, 2), ["reproduce/work/fat.o", fatObj]]))).toThrow();

      expect(Bun.spawnSync(["clang", "-c", "fat.c", "-o", "normal.o"], { cwd: directory }).exitCode).toBe(0);
      const normalObj = readFileSync(join(directory, "normal.o"));
      expect(inspectLinkerArchive(linkerArchive([...entries.slice(0, 2), ["reproduce/work/normal.o", normalObj]])).inputs)
        .toEqual([{ path: "/work/normal.o", sha256: digest(normalObj) }]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("Linker members", () => {
  const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
  const combine = (...members: Buffer[]) => Buffer.concat([members[0]!, ...members.slice(1).map((m) => m.subarray(8))]);

  test("Identifies regular, GNU-long, and BSD member names and rejects ambiguous or malformed records", () => {
    const longName = "long-member-name.o";
    const bsdName = "bsd-member-name.o";
    const archive = combine(objectArchive("first.o/", Buffer.from("first")),
      objectArchive("//", Buffer.from(`${longName}/\n`)), objectArchive("/0", Buffer.from("second")),
      objectArchive(`#1/${bsdName.length}`, Buffer.from(`${bsdName}third`)));
    expect(inspectArchiveMembers(archive)).toEqual([
      { name: "first.o", sha256: digest("first") },
      { name: longName, sha256: digest("second") },
      { name: bsdName, sha256: digest("third") },
    ]);

    const short = objectArchive("same.o/", Buffer.from("first"));
    for (const ambig of [
      combine(short, objectArchive("same.o/", Buffer.from("second"))),
      objectArchive("/0", Buffer.from("object")),
      objectArchive("../bad.o/", Buffer.from("object")),
    ]) {
      expect(inspectArchiveMembers(ambig)).toBeNull();
    }

    const badPadding = objectArchive("member.o/", Buffer.from("x")); badPadding[badPadding.length - 1] = 0;
    const truncated = objectArchive("member.o/", Buffer.from("x")).subarray(0, 68);
    for (const bad of [badPadding, truncated, objectArchive("#1/12", Buffer.from("short"))]) {
      expect(() => inspectArchiveMembers(bad)).toThrow();
    }
  });

  test("Verifies selected map members against captured archive bytes", () => {
    const member = { name: "worker.o", sha256: digest("object") };
    const archive = { path: "/work/libworkers.a", sha256: digest("archive"), members: [member] };
    const row = (owner: string) => `    1000 1000 10 1 ${owner}:(.text)\n`;
    const end = "\nCross Reference Table\n";
    expect(verifyMapArchiveMembers(row(`${archive.path}(${member.name})`) + end, "/work", [archive])).toBe(true);
    for (const map of [row(`${archive.path}(other.o)`) + end, row("/work/other.a(worker.o)") + end, row(`${archive.path}(${member.name})`)]) {
      expect(verifyMapArchiveMembers(map, "/work", [archive])).toBe(false);
    }
    expect(verifyMapArchiveMembers(row(`${archive.path}(${member.name})`) + end, "/work", [{ ...archive, members: null }])).toBe(false);
    expect(verifyMapArchiveMembers(row(`${archive.path}(${member.name})`) + end, "/work", [archive, archive])).toBe(false);
  });
});
