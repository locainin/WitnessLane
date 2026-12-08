// Shared server validation and Node.js errno narrowing utilities

export const UUID_V4_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
export const UUID_V4_RE = new RegExp(`^${UUID_V4_PATTERN}$`);

export function isUuidV4(value: string): boolean {
  return UUID_V4_RE.test(value);
}

export function errnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}
