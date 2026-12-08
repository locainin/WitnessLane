// Manages source inspections and their immutable snapshots
// Keeps source identities available for later capture requests
// Bounds retained snapshots and reports inspection errors

import { createHash, randomUUID } from "node:crypto";
import { InspectionSchema, type InspectRequest, type Inspection, type SourceRegion } from "../core/source/protocol";
import { canonicalize, SourceError } from "../core/source/input";
import { createParserProcess, ParserProcessError } from "./parser-process";

const maxSnapshots = 16;

export class InspectionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string,
    readonly regions?: SourceRegion[], readonly allowNone?: boolean) {
    super(message);
  }
}

function sourceError(code: string): InspectionError {
  switch (code) {
    case "SOURCE_TOO_LARGE": return new InspectionError(413, code, "Source exceeds the 64 KiB limit.");
    case "TOO_MANY_LINES": return new InspectionError(422, code, "Source exceeds the 2,000-line limit.");
    case "INVALID_SOURCE": return new InspectionError(422, code, "Source contains invalid characters.");
    case "PARSE_TIMEOUT": return new InspectionError(503, code, "Parsing exceeded its time limit. Try a smaller source.");
    default: return new InspectionError(503, "PARSE_FAILED", "Source parsing failed. Try inspecting again.");
  }
}

class InspectionStore {
  // Store a separate bounded snapshot so later edits cannot alter a job
  private readonly snapshots = new Map<string, { expiresAt: number; inspection: Inspection }>();
  private readonly expired = new Set<string>();

  constructor(private readonly ttlMs: number) {}

  private expire(id: string) {
    this.snapshots.delete(id);
    this.expired.add(id);
    // Tombstones stay bounded while recent stale IDs get a clear error
    if (this.expired.size > maxSnapshots) this.expired.delete(this.expired.values().next().value!);
  }

  private prune() {
    const now = Date.now();
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.expiresAt <= now) this.expire(id);
    }
  }

  save(inspection: Inspection) {
    this.prune();
    if (this.snapshots.size >= maxSnapshots) this.expire(this.snapshots.keys().next().value!);
    this.snapshots.set(inspection.id, { expiresAt: Date.now() + this.ttlMs, inspection: structuredClone(inspection) });
  }

  get(id: string): Inspection {
    this.prune();
    const snapshot = this.snapshots.get(id);
    if (snapshot) return snapshot.inspection;
    if (this.expired.has(id)) throw new InspectionError(410, "INSPECTION_EXPIRED", "Inspection expired. Inspect the source again.");
    throw new InspectionError(404, "INSPECTION_NOT_FOUND", "Inspection not found. Inspect the source again.");
  }
}

export function createInspectionService(options: { parserChildUrl: URL; parseTimeoutMs: number; snapshotTtlMs: number }) {
  const snapshots = new InspectionStore(options.snapshotTtlMs);
  const parser = createParserProcess(options.parserChildUrl, options.parseTimeoutMs);
  let busy = false;

  return {
    async inspect(request: InspectRequest): Promise<Inspection> {
      if (busy) throw new InspectionError(409, "PARSE_BUSY", "Another inspection is in progress. Try again shortly.");
      let canonicalText: string;
      try {
        canonicalText = canonicalize(request.text);
      } catch (error) {
        if (error instanceof SourceError) throw sourceError(error.code);
        throw error;
      }
      busy = true;
      try {
        const facts = await parser.parse(canonicalText);
        // Hash the canonical text without granting fixture or execution status
        const inspection = InspectionSchema.parse({
          ...facts,
          id: randomUUID(),
          provenance: "source",
          submittedText: request.text,
          canonicalText,
          sourceHash: createHash("sha256").update(canonicalText).digest("hex"),
        });
        snapshots.save(inspection);
        return inspection;
      } catch (error) {
        if (error instanceof ParserProcessError) throw sourceError(error.code);
        throw error;
      } finally {
        busy = false;
      }
    },
    get(id: string): Inspection {
      return snapshots.get(id);
    },
    stop: () => parser.stop(),
  };
}
