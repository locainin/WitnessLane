// Resolves detector paths without retaining local producer filenames

import { sha256 } from "../trace";

export interface DetectorSourceFile {
  readonly file: string;
  readonly sourceId: string;
  readonly pathSha256?: string | null | undefined;
}

export function detectorSourceResolver(files: readonly DetectorSourceFile[]) {
  const redacted = files.some(({ pathSha256 }) => pathSha256 !== undefined);
  const byPath = new Map<string, DetectorSourceFile | null>();
  for (const file of files) {
    const key = redacted ? file.pathSha256 : file.file;
    if (!key) continue;
    byPath.set(key, byPath.has(key) ? null : file);
  }
  const hashes = new Map<string, Promise<string>>();
  return {
    redacted,
    async resolve(path: string | null): Promise<DetectorSourceFile | undefined> {
      if (path === null) return undefined;
      if (!redacted) return byPath.get(path) ?? undefined;
      let hash = hashes.get(path);
      if (!hash) { hash = sha256(path); hashes.set(path, hash); }
      return byPath.get(await hash) ?? undefined;
    },
  };
}
