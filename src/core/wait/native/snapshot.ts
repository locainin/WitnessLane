// Parses frozen Linux task snapshots for wait analysis
// Recognizes supported futex waits and address ranges
// Keeps architecture and observed memory bounds explicit

export interface TaskReading {
  pid: number;
  tid: number;
  state: string;
  wchan: string;
  syscall: string;
}

export interface FrozenWaitSnapshot {
  pid: number;
  architecture: string;
  before: TaskReading[];
  tasks: TaskReading[];
}

export interface FutexWait {
  address: string;
  expected: number;
  operation: "wait" | "wait-bitset";
  private: boolean;
}

const maxAddress = (1n << 64n) - 1n;

function register(value: string | undefined): bigint | null {
  return value && /^0x[\da-f]{1,16}$/i.test(value) ? BigInt(value) : null;
}

function futexRegisters(raw: string, architecture: string): bigint[] | null {
  const [number, ...fields] = raw.trim().split(/\s+/);
  if (architecture !== "x64" || number !== "202" || fields.length !== 8) return null;
  const args = fields.map(register);
  return args.every((arg): arg is bigint => arg !== null) ? args : null;
}

function futexOperation(op: bigint, bitset: bigint): FutexWait["operation"] | null {
  if ((op & ~0x1ffn) !== 0n) return null;
  const command = op & 0x7fn;
  if (command === 0n && (op & 0x100n) === 0n) return "wait";
  if (command === 9n && BigInt.asUintN(32, bitset) !== 0n) return "wait-bitset";
  return null;
}

export function parseFutexWait(raw: string, architecture: string): FutexWait | null {
  const args = futexRegisters(raw, architecture);
  if (!args) return null;
  const [address, op, expected, timeout, , bitset] = args;
  if (!address || address % 4n || op === undefined || expected === undefined || bitset === undefined || timeout !== 0n) return null;
  const operation = futexOperation(op, bitset);
  if (!operation) return null;
  // Stopped syscall registers describe a blocking path, not futex queue membership
  return { address: address.toString(), expected: Number(BigInt.asUintN(32, expected)), operation, private: (op & 0x80n) !== 0n };
}

export function matchesFutexRange(wait: FutexWait, address: string, size: string, word: number | null): boolean {
  if (!/^\d{1,20}$/.test(address) || !/^\d{1,20}$/.test(size) || word !== wait.expected) return false;
  const start = BigInt(address);
  const end = start + BigInt(size);
  const futex = BigInt(wait.address);
  return start > 0n && end <= maxAddress + 1n && futex >= start && futex + 4n <= end;
}
