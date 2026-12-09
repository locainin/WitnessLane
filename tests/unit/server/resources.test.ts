// What: Tests host and guest capture resource reporting (Guest resources, Host resources).
// Why: Protects the src/server/resources/guest, src/server/resources/host invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestMemoryBytes, guestMemoryState, guestScratchFits } from "../../../src/server/resources/guest";
import { type ResourceSnapshot, captureBudget, inspectResources } from "../../../src/server/resources/host";

describe("Guest resources", () => {
  const mib = 1024n * 1024n;
  const hostReserve = 512n * mib;

  test("Checks guest memory, pending reserves, and scratch fit", () => {
    const needed = guestMemoryBytes + hostReserve;
    expect(guestMemoryState(null)).toBe("unknown");
    expect(guestMemoryState(needed - 1n)).toBe("insufficient");
    expect(guestMemoryState(needed)).toBe("ready");
    expect(guestMemoryState(needed + 400n * mib - 1n, 400n * mib)).toBe("insufficient");
    expect(guestMemoryState(needed + 400n * mib, 400n * mib)).toBe("ready");
    expect(guestScratchFits(1_600n * mib - 1n, 10_000n * mib, 600n * mib)).toBe(false);
    expect(guestScratchFits(1_600n * mib, 10_000n * mib, 600n * mib)).toBe(true);
  });
});

describe("Host resources", () => {
  const gib = 1024n * 1024n * 1024n;
  const snapshot = (memory: bigint, available: bigint, total: bigint): ResourceSnapshot => ({
    memoryAvailableBytes: memory, memoryReportedBytes: memory,
    diskAvailableBytes: available, diskTotalBytes: total, cgroupLimited: true, diskBackedByMemory: false,
  });

  test("Budget reflects resources, retained data, tmpfs, and unknown cgroups", () => {
    const small = captureBudget(snapshot(2n * gib, 40n * gib, 100n * gib), 2n * gib);
    expect(small.bufferBytes).toBe(2n * gib / 20n);
    expect(small.diskBudgetBytes).toBe(8n * gib);

    expect(captureBudget(snapshot(gib, 9n * gib, 100n * gib), 0n).diskBudgetBytes).toBe(0n);
    expect(captureBudget(snapshot(gib, 50n * gib, 100n * gib), 11n * gib).diskBudgetBytes).toBe(0n);

    const unknown = { ...snapshot(gib, 40n * gib, 100n * gib), memoryAvailableBytes: null, cgroupLimited: null };
    expect(captureBudget(unknown, 0n)).toMatchObject({ bufferBytes: 0n, diskBudgetBytes: 10n * gib });

    const tmpfs = { ...snapshot(2n * gib, 40n * gib, 100n * gib), diskBackedByMemory: true };
    expect(captureBudget(tmpfs, 0n).diskBudgetBytes).toBe(2n * gib / 20n);
    expect(captureBudget({ ...tmpfs, memoryAvailableBytes: null, cgroupLimited: null }, 0n).diskBudgetBytes).toBe(0n);

    const huge = 2n ** 62n;
    expect(captureBudget(snapshot(huge, huge, huge), 7n)).toMatchObject({ bufferBytes: huge / 20n, diskBudgetBytes: huge / 10n - 7n });
  });

  test("Rejects invalid measurements", () => {
    expect(() => captureBudget(snapshot(-1n, gib, gib), 0n)).toThrow();
    expect(() => captureBudget(snapshot(gib, -1n, gib), 0n)).toThrow();
    expect(() => captureBudget(snapshot(gib, gib + 1n, gib), 0n)).toThrow();
    expect(() => captureBudget(snapshot(gib, gib, gib), -1n)).toThrow();
    expect(() => captureBudget({ ...snapshot(gib, gib, gib), cgroupLimited: null }, 0n)).toThrow();
  });

  test("Nested cgroups constrain memory and excess disables buffering", async () => {
    const root = await mkdtemp(join(tmpdir(), "witness-resources-"));
    const proc = join(root, "proc");
    const mount = join(root, "space with tab");
    try {
      await mkdir(join(proc, "self"), { recursive: true });
      await mkdir(join(mount, "parent", "child"), { recursive: true });
      await writeFile(join(proc, "meminfo"), "MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\n");
      await writeFile(join(proc, "self", "cgroup"), "0::/parent/child\n");
      await writeFile(join(proc, "self", "mountinfo"), `38 29 0:36 / ${mount.replaceAll(" ", "\\040")} rw - cgroup2 cgroup rw\n`);
      for (const [dir, current, max, high] of [["parent", 3n * gib, 6n * gib, 5n * gib], ["parent/child", gib, 5n * gib, 4n * gib]] as const) {
        await writeFile(join(mount, dir, "memory.current"), String(current));
        await writeFile(join(mount, dir, "memory.max"), String(max));
        await writeFile(join(mount, dir, "memory.high"), String(high));
      }
      const resources = await inspectResources(root, { procRoot: proc });
      expect(resources).toMatchObject({ memoryAvailableBytes: 2n * gib, cgroupLimited: true });
      await writeFile(join(mount, "parent/child", "memory.current"), String(6n * gib));
      const exceeded = await inspectResources(root, { procRoot: proc });
      expect(exceeded.memoryAvailableBytes).toBe(0n);
      expect(captureBudget(exceeded, 0n).bufferBytes).toBe(0n);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("Hidden or missing cgroup hierarchy reports unknown memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "witness-resources-"));
    const proc = join(root, "proc");
    const mount = join(root, "cgroup");
    try {
      await mkdir(join(proc, "self"), { recursive: true });
      await mkdir(join(mount, "child"), { recursive: true });
      await writeFile(join(proc, "meminfo"), "MemAvailable: 8388608 kB\n");
      await writeFile(join(proc, "self", "cgroup"), "0::/parent/child\n");
      await writeFile(join(proc, "self", "mountinfo"), `38 29 0:36 /parent ${mount} rw - cgroup2 cgroup rw\n`);
      for (const dir of [mount, join(mount, "child")]) {
        await writeFile(join(dir, "memory.max"), String(4n * gib));
        await writeFile(join(dir, "memory.high"), "max");
        await writeFile(join(dir, "memory.current"), String(gib));
      }
      const hidden = await inspectResources(root, { procRoot: proc });
      expect(hidden).toMatchObject({ memoryReportedBytes: 8n * gib, memoryAvailableBytes: null, cgroupLimited: null });

      await writeFile(join(proc, "self", "cgroup"), "0::/\n");
      await writeFile(join(proc, "self", "mountinfo"), "");
      const missing = await inspectResources(root, { procRoot: proc });
      expect(missing).toMatchObject({ memoryAvailableBytes: null, cgroupLimited: null });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("Conflicting, malformed, or symlinked resource paths fail closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "witness-resources-"));
    const proc = join(root, "proc");
    try {
      await mkdir(join(proc, "self"), { recursive: true });
      await writeFile(join(proc, "meminfo"), "MemAvailable: 524288 kB\n");
      await writeFile(join(proc, "self", "cgroup"), "0::/\n0::/other\n");
      await writeFile(join(proc, "self", "mountinfo"), "");
      await expect(inspectResources(root, { procRoot: proc })).rejects.toThrow();

      await writeFile(join(proc, "self", "cgroup"), "0::/\n");
      await writeFile(join(proc, "meminfo"), "MemAvailable: 9999999999999999999999999999999999 kB\n");
      await expect(inspectResources(root, { procRoot: proc })).rejects.toThrow();

      await symlink(root, join(root, "alias"));
      await expect(inspectResources(join(root, "alias"), { procRoot: proc })).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("Inspects live host", async () => {
    const resources = await inspectResources(tmpdir());
    expect(resources.memoryReportedBytes).toBeGreaterThan(0n);
    expect(resources.diskAvailableBytes).toBeGreaterThan(0n);
    if (resources.memoryAvailableBytes !== null) {
      expect(resources.memoryAvailableBytes).toBeLessThanOrEqual(resources.memoryReportedBytes);
    }
  });
});
