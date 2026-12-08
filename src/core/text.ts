// Handles display text and UTF-16 character boundaries
// Preserves complete Unicode characters when clipping text
// Shared by source views and recording validation

export function splitsUnicodeCharacter(text: string, offset: number): boolean {
  // Treat a low surrogate as the second half of a character
  const unit = text.charCodeAt(offset);
  return unit >= 0xdc00 && unit <= 0xdfff;
}

export function truncateText(value: string, limit: number): string {
  if (limit <= 0) return "";
  if (value.length <= limit) return value;
  let end = limit - 1;
  const unit = value.charCodeAt(end - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) end--;
  return `${value.slice(0, end)}…`;
}
