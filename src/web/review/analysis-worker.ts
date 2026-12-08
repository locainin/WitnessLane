// Executes a recording review away from the replay thread
// Receives only validated evidence from the owning viewer
// Returns one bounded analysis result or a controlled error

import type { ReviewWork } from "./protocol";
import { executeWorkerReview } from "./execution";

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = async (event: MessageEvent<unknown>) => {
  let reply;
  try {
    reply = await executeWorkerReview(event.data as ReviewWork);
  } catch {
    reply = { kind: "error", message: "Recording analysis could not complete." } as const;
  }
  try {
    self.postMessage(reply);
  } catch {
    self.postMessage({ kind: "error", message: "The analysis result could not be transferred." });
  }
};
