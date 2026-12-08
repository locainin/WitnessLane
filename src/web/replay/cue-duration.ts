// Chooses animation duration for the playback cadence
// Leaves time for the resulting static state to remain visible
// Disables movement while seeking through events

export function cueDuration(cadence: number | null, seeking: boolean): number {
  return seeking ? 0 : Math.min(450, cadence === null ? 450 : cadence * 0.8);
}
