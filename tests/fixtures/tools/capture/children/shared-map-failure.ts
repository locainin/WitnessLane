import * as ffi from "bun:ffi";
import { mock } from "bun:test";
import { fstatSync } from "node:fs";

// Injects mmap failures without exposing invalid pointers to the reader


const mode = process.argv[2];
const failures = { bigint: 0xffffffffffffffffn, signed: -1, rounded: Number(0xffffffffffffffffn), nil: null, rlimit: null };
if (!mode || !(mode in failures)) throw new Error("Unknown mapping failure");
const sentinel = failures[mode as keyof typeof failures];
const dlopen = ffi.dlopen;
let descriptor = -1;
let unmapped = false;
let closed = false;

mock.module("bun:ffi", () => ({
  ...ffi,
  dlopen(name: string, definitions: Parameters<typeof ffi.dlopen>[1]) {
    const library = dlopen(name, definitions);
    const symbols = new Proxy(library.symbols, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (key === "getrlimit" && mode === "rlimit") return () => -1;
        if (key === "mmap") return () => sentinel;
        if (key === "munmap") return () => { unmapped = true; return 0; };
        if (key === "memfd_create") return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value as (...args: unknown[]) => unknown, target, args);
          if (typeof result === "number") descriptor = result;
          return result;
        };
        return value;
      },
    });
    return { symbols, close: () => { closed = true; library.close(); } };
  },
}));

const { SharedOutput } = await import("../../../../../tools/capture/io/output");
let error: unknown;
try { new SharedOutput(Buffer.alloc(16), 0); }
catch (cause) { error = cause; }
const expected = mode === "rlimit" ? "Unable to read file size limit" : "Unable to map recorder channel";
if (!(error instanceof Error) || error.message !== expected) throw new Error("Recorder setup failure was not rejected");
if (!closed || unmapped) throw new Error("Invalid mapping cleanup");
if (mode === "rlimit") {
  if (descriptor !== -1) throw new Error("Recorder descriptor opened before limit check");
} else {
  if (descriptor < 0) throw new Error("Recorder descriptor was not opened");
  try { fstatSync(descriptor); throw new Error("Recorder descriptor remained open"); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EBADF") throw cause; }
}
