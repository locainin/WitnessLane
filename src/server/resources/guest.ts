// Defines the memory reservation for the capture guest
// Compares the configured guest size with measured host headroom
// Reports unknown capacity separately from insufficient memory

import type { ResourceSnapshot } from "./host";

export const guestMemoryMiB = 3072;
export const guestMemoryBytes = BigInt(guestMemoryMiB) * 1024n * 1024n;
const hostReserveBytes = 512n * 1024n * 1024n;

export function guestMemoryState(available: bigint | null, pendingBytes = 0n): "ready" | "insufficient" | "unknown" {
  if (available === null) return "unknown";
  return available >= guestMemoryBytes + hostReserveBytes + pendingBytes ? "ready" : "insufficient";
}

// Leave the same ten percent filesystem reserve used for event archives
export function guestScratchFits(available: bigint, total: bigint, pendingBytes: bigint): boolean {
  return available >= total / 10n + pendingBytes;
}

export function guestResourceState(snapshot: ResourceSnapshot, copyBytes: bigint, extraDisk = 0n, extraMemory = 0n):
  "ready" | "storage-low" | "memory-low" | "memory-unknown" {
  if (!guestScratchFits(snapshot.diskAvailableBytes, snapshot.diskTotalBytes, copyBytes + extraDisk)) return "storage-low";
  const memory = guestMemoryState(snapshot.memoryAvailableBytes, (snapshot.diskBackedByMemory ? copyBytes : 0n) + extraMemory);
  return memory === "unknown" ? "memory-unknown" : memory === "insufficient" ? "memory-low" : "ready";
}
