// Checks the internal contents of a scalar trace
// Validates references, event payloads and call relationships
// Rejects inconsistent evidence before replay

import type { TraceBundle } from "../trace";
import { indexesFor, reject } from "./validation-context";
import { validateEvents } from "./validation-events";
import { validateRelations } from "./validation-order";
import { validateStructure } from "./validation-structure";

export async function validateContents(bundle: TraceBundle, compilerSources?: Readonly<{ passSha256: string; bridgeSha256: string }>): Promise<void> {
  // Preserve phase order so the first diagnostic stays stable
  const indexes = indexesFor(bundle);
  await validateStructure(bundle, indexes, compilerSources);
  validateEvents(bundle, indexes);
  validateRelations(bundle, indexes);
  if ((bundle.supervisor.termination === "exited" || bundle.supervisor.termination === "signaled") !== (bundle.supervisor.code !== null)) reject("Invalid supervisor outcome");
}
