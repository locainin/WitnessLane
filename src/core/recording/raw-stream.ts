// Defines the raw archive chunk and page contracts
// Carries byte offsets, size, truncation and digest metadata
// Shared by the guest transport and browser reader

export const rawChunkBytes = 16 * 1024;
export interface RawArchiveSummary { size: number; truncated: boolean; sha256: string }
export interface RawArchivePage extends RawArchiveSummary { offset: number; nextOffset: number; data: string }
export interface RawArchiveBytesPage extends RawArchiveSummary { offset: number; nextOffset: number; data: Uint8Array }
