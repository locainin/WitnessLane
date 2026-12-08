// Checks stable Bun releases in the supported runtime series

export function compatibleBunVersion(version: string): boolean {
  const match = /^1\.4\.(0|[1-9][0-9]*)$/.exec(version);
  if (!match) return false;
  // The earliest tested stable patch sets the floor for this runtime series
  const patch = Number(match[1]);
  return Number.isSafeInteger(patch) && patch >= 4;
}
