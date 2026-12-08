// Retains cleanup intent for finished worker repair jobs
// Retries only explicitly marked staging directories
// Uses the capacity lock while consuming a marker

import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode, isUuidV4 } from "../../runtime-utils";
import { withWorkerCapacityLock } from "../storage";

const marks = (cache: string) => join(cache, "pending-cleanup");
const missing = (error: unknown) => errnoCode(error) === "ENOENT";
export class WorkerCleanupMarkerError extends Error {}

async function directory(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error("Invalid cleanup directory");
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function markerDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw new Error("Invalid cleanup marker directory");
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function validMarker(path: string, id: string): Promise<boolean> {
  try {
    if (!isUuidV4(id)) throw new Error("Invalid cleanup identity");
    const info = await lstat(path);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw new Error("Invalid cleanup marker");
    const entries = await opendir(path);
    for await (const _entry of entries) throw new Error("Invalid cleanup marker");
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function ensureMarker(cache: string, id: string): Promise<void> {
  const base = marks(cache);
  let created = false;
  try { await mkdir(base, { mode: 0o700 }); created = true; }
  catch (error) { if (errnoCode(error) !== "EEXIST") throw error; }
  if (created) await syncDirectory(cache);
  if (!await markerDirectory(base)) throw new Error("Missing cleanup marker directory");
  const marker = join(base, id);
  if (await validMarker(marker, id)) return;
  // Creating the empty directory atomically publishes the cleanup intent
  try { await mkdir(marker, { mode: 0o700 }); }
  catch (error) { if (errnoCode(error) !== "EEXIST" || !await validMarker(marker, id)) throw error; }
  await syncDirectory(base);
}

async function removeMarked(cache: string, id: string): Promise<void> {
  const base = marks(cache);
  let markerRoot;
  try { markerRoot = await open(base, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch (error) { if (missing(error)) return; throw error; }
  try {
    const info = await markerRoot.stat();
    if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw new Error("Invalid cleanup marker directory");
    const marker = `/proc/self/fd/${markerRoot.fd}/${id}`;
    if (!await validMarker(marker, id)) return;
    let staging;
    try { staging = await open(join(cache, "staging"), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
    catch (error) { if (!missing(error)) throw error; }
    if (staging) {
      try {
        // Keep deletion under the opened staging directory if its path changes
        const job = `/proc/self/fd/${staging.fd}/${id}`;
        if (await directory(job)) { await rm(job, { recursive: true, force: true }); await staging.sync(); }
      } finally { await staging.close(); }
    }
    await rmdir(marker).catch((error: unknown) => { if (!missing(error)) throw error; });
    await markerRoot.sync();
  } finally { await markerRoot.close(); }
}

export async function hasPendingWorkerCleanup(cache: string): Promise<boolean> {
  const base = marks(cache);
  if (!await markerDirectory(base)) return false;
  const entries = await opendir(base);
  for await (const entry of entries) if (isUuidV4(entry.name)) return true;
  return false;
}

export async function cleanupWorkerJob(cache: string, id: string): Promise<void> {
  if (!isUuidV4(id)) throw new Error("Invalid setup identity");
  const staging = join(cache, "staging");
  const job = join(staging, id);
  // An unstarted job has nothing to mark and may not have created the lock yet
  if (await directory(staging) && await directory(job)) {
    try { await ensureMarker(cache, id); }
    catch (error) { throw new WorkerCleanupMarkerError("Cleanup marker could not be saved", { cause: error }); }
  }
  else if (!await hasPendingWorkerCleanup(cache)) return;
  await withWorkerCapacityLock(cache, async () => {
    if (await markerDirectory(marks(cache))) await removeMarked(cache, id);
  });
}

export async function retryPendingWorkerCleanup(cache: string): Promise<void> {
  if (!await hasPendingWorkerCleanup(cache)) return;
  await withWorkerCapacityLock(cache, async () => {
    const base = marks(cache);
    if (!await markerDirectory(base)) return;
    const entries = await opendir(base);
    const pending: string[] = [];
    let count = 0;
    for await (const entry of entries) {
      if (++count > 16_384) throw new Error("Too many cleanup entries");
      if (isUuidV4(entry.name)) pending.push(entry.name);
    }
    for (const id of pending) await removeMarked(cache, id);
  });
}
