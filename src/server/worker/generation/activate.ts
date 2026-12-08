// Activates a verified capture worker generation
// Stages its files before updating the active generation
// Preserves the previous generation when preparation fails

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../../runtime-utils";
import { createWorkerGenerationStore, type WorkerGeneration } from "./store";
import { verifyWorkerCandidate } from "./verify-candidate";

const files = ["manifest.json", "kernel", "guest.cpio.gz"] as const;

async function directory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error("Invalid worker directory");
}

async function verify(root: string, generation: WorkerGeneration): Promise<void> {
  await verifyWorkerCandidate(root, generation, new AbortController().signal);
}

async function makeDirectory(path: string): Promise<boolean> {
  try { await mkdir(path, { mode: 0o700 }); return true; }
  catch (error) { if (errnoCode(error) !== "EEXIST") throw error; return false; }
}

async function linkCandidate(source: string, destination: string): Promise<void> {
  for (const name of files) {
    const path = join(source, name);
    if (!(await lstat(path)).isFile()) throw new Error("Invalid candidate file");
    await link(path, join(destination, name));
    await chmod(join(destination, name), 0o400);
  }
}

async function stageGeneration(cache: string, job: string, id: string): Promise<{ generation: WorkerGeneration; created: boolean; destination: string }> {
  const store = createWorkerGenerationStore(cache);
  const candidate = store.candidateGeneration(job, id);
  const generations = join(cache, "generations");
  await makeDirectory(generations);
  await directory(generations);
  const destination = join(generations, id);
  const created = await makeDirectory(destination);
  await directory(destination);
  try {
    if (created) await linkCandidate(join(cache, "staging", job, "candidate"), destination);
    return { generation: store.generationById(candidate.id), created, destination };
  } catch (error) {
    if (created) await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function activateWorkerGeneration(root: string, cache: string, job: string, id: string): Promise<void> {
  const store = createWorkerGenerationStore(cache);
  await verify(root, store.candidateGeneration(job, id));
  const staged = await stageGeneration(cache, job, id);
  let committed = false;
  try {
    await verify(root, staged.generation);
    // No live pointer references the new generation before this cleanup
    await rm(join(cache, "staging", job), { recursive: true, force: true });
    const temporary = join(cache, `active-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${id}\n`, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode: 0o600 });
      // Rename is the only operation that switches the active generation
      await rename(temporary, join(cache, "active"));
      committed = true;
    } finally { await rm(temporary, { force: true }); }
  } finally {
    if (staged.created && !committed) await rm(staged.destination, { recursive: true, force: true });
  }
}
