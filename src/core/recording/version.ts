// Lists native recording versions understood by the current reader
// Keeps worker routing and recording validation in agreement

export const nativeRecordingVersions = [3, 4, 5, 6] as const;
export type NativeRecordingVersion = typeof nativeRecordingVersions[number];

export function isNativeRecordingVersion(value: unknown): value is NativeRecordingVersion {
  return nativeRecordingVersions.some((version) => version === value);
}
