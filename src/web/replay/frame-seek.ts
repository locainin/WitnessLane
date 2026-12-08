// Schedules replay seeks on the next animation frame
// Combines rapid cursor updates into one pending seek
// Allows stale seeks to be canceled during navigation

export class FrameSeek {
  private frame: number | null = null;
  private pending: number | null = null;

  constructor(private readonly move: (position: number) => void) {}

  schedule(position: number): void {
    if (this.frame !== null) { this.pending = position; return; }
    // The first value keeps controls current while later input coalesces until paint
    this.move(position);
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      const position = this.pending; this.pending = null;
      if (position !== null) this.move(position);
    });
  }

  flush(): void {
    // Finish the latest input before another control reads the replay position
    const position = this.pending;
    this.cancel();
    if (position !== null) this.move(position);
  }

  cancel(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null; this.pending = null;
  }
}
