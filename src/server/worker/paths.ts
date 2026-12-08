// Defines the local paths used by the capture worker
// Resolves the project root relative to this module
// Keeps worker cache data under the local run directory

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
export const workerPaths = Object.freeze({ root, cache: join(root, ".local-runs", "worker") });
