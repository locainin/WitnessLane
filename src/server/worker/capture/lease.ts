// Checks ownership of the worker capacity lease
// Matches the private handshake before interpreting process exit
// Distinguishes an occupied lease from a failed worker start

// Keep the lock-conflict status outside util-linux's sysexits range
export const lockConflictStatus = 200;
export const leaseHandshake = 'printf "%s\\n" "$1" >&3 || exit 70; exec 3>&-; shift; exec "$@"';

// Only the host wrapper can write this private handshake before it starts QEMU
export class WorkerLease {
  private readonly expected: Buffer;
  private received = 0;

  constructor(nonce: string) {
    this.expected = Buffer.from(`${nonce}\n`);
  }

  push(bytes: Buffer): void {
    const end = this.received + bytes.length;
    if (end > this.expected.length || !this.expected.subarray(this.received, end).equals(bytes)) {
      throw new Error("Invalid worker lease handshake");
    }
    this.received = end;
  }

  get acquired(): boolean { return this.received === this.expected.length; }

  exit(status: number | null): "ready" | "busy" | "lease" | "exit" {
    if (this.received === 0 && status === lockConflictStatus) return "busy";
    if (!this.acquired) return "lease";
    return status === 0 ? "ready" : "exit";
  }
}
