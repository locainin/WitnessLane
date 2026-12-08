// Builds identity indexes for validated trace data
// Rejects duplicate IDs before they can resolve ambiguously
// Freezes the accepted snapshot for later consumers

export function indexById<T extends { id: string }>(items: readonly T[], name: string,
  reject: (message: string) => never): Map<string, T> {
  const index = new Map<string, T>();
  for (const item of items) {
    if (index.has(item.id)) reject(`Duplicate ${name} ID`);
    index.set(item.id, item);
  }
  return index;
}

const frozenSnapshots = new WeakSet<object>();

export function isFrozenSnapshot(value: object): boolean {
  return frozenSnapshots.has(value);
}

// Validation creates bounded JSON shapes before they become shared replay snapshots
export function freezeSnapshot(value: unknown): void {
  if (value === null || typeof value !== "object" || frozenSnapshots.has(value)) return;
  const visiting = new WeakSet<object>();
  function freeze(item: unknown): void {
    if (item === null || typeof item !== "object" || frozenSnapshots.has(item) || visiting.has(item)) return;
    visiting.add(item);
    Object.freeze(item);
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) freeze(item[i]);
    } else {
      for (const key in item) {
        if (Object.prototype.hasOwnProperty.call(item, key)) freeze((item as Record<string, unknown>)[key]);
      }
    }
  }
  freeze(value);
  frozenSnapshots.add(value);
}
