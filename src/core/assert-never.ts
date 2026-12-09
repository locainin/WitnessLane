// Enforces compile-time exhaustiveness on discriminated union switches

export function assertNever(value: never, context?: string): never {
  throw new Error(context ? `Unexpected ${context}: ${String(value)}` : `Unexpected value: ${String(value)}`);
}
