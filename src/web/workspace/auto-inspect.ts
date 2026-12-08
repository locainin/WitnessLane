// Schedules automatic inspection after source changes
// Runs one inspection while retaining the latest pending input
// Prevents stale results from replacing newer source

interface AutoInspectOptions<Input, Result> {
  inspect: (input: Input, signal: AbortSignal) => Promise<Result>;
  onStart?: (input: Input) => void;
  onResult: (input: Input, result: Result) => void;
  onError: (input: Input, error: unknown) => void;
}

// Serialize server work while retaining only the newest waiting source
export class AutoInspect<Input, Result> {
  private active = false;
  private pending: { input: Input } | null = null;

  constructor(private readonly options: AutoInspectOptions<Input, Result>) {}

  schedule(input: Input): void {
    // A newer source replaces waiting work but never starts a second parser
    this.pending = { input };
    this.start();
  }

  cancelPending(): void {
    this.pending = null;
  }

  private start(): void {
    if (this.active || this.pending === null) return;
    const { input } = this.pending;
    this.pending = null;
    this.active = true;
    void this.run(input);
  }

  private async run(input: Input): Promise<void> {
    try {
      this.options.onStart?.(input);
      const result = await this.options.inspect(input, AbortSignal.timeout(15_000));
      this.options.onResult(input, result);
    } catch (error) {
      this.options.onError(input, error);
    } finally {
      this.active = false;
      this.start();
    }
  }
}
