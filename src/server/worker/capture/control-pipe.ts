// Keeps a private control pipe for the host process owner

import { dlopen, ptr } from "bun:ffi";
import { closeSync, writeSync } from "node:fs";
import { errnoCode } from "../../runtime-utils";

const closeOnExec = 1 << 19;
export function createControlPipe() {
  const libc = dlopen("libc.so.6", { pipe2: { args: ["ptr", "i32"], returns: "i32" } });
  const descriptors = new Int32Array(2);
  try {
    if (libc.symbols.pipe2(ptr(descriptors), closeOnExec) !== 0) throw new Error("Could not create worker control pipe");
  } finally { libc.close(); }
  let reader = descriptors[0]!;
  let writer = descriptors[1]!;
  const closeReader = () => {
    if (reader >= 0) { closeSync(reader); reader = -1; }
  };
  return {
    reader,
    closeReader,
    send(command: "C" | "S" | "K" | "F"): boolean {
      if (writer < 0) return false;
      try { return writeSync(writer, Buffer.from(command)) === 1; }
      catch (error) {
        const code = errnoCode(error);
        if (code === "EPIPE" || code === "EBADF" || code === "EAGAIN") return false;
        throw error;
      }
    },
    close() {
      closeReader();
      if (writer >= 0) { closeSync(writer); writer = -1; }
    },
  };
}
