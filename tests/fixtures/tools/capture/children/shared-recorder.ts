import { fstatSync, ftruncateSync, readFileSync, readSync, writeFileSync, writeSync } from "node:fs";

// Simulates recorder commits in the inherited shared channels
// Leaves controlled gaps and damage for supervisor tests


const slotBytes = 1032;
const slotStart = 64;
const mode = process.argv[2];
if (mode === "limit-probe") writeFileSync(process.argv[3]!, "started");
const encoder = new TextEncoder();
const metadata = /^([0-9a-f]{32}):(\d+):(\d+)$/.exec(process.env["WL_OBSERVER_TRANSPORT"] ?? "");
if (!metadata) throw new Error("Missing recorder bootstrap metadata");
const [, token, eventsText, nativeText] = metadata;
const events = Number(eventsText);
const native = Number(nativeText);
if (!Number.isSafeInteger(events) || !Number.isSafeInteger(native) || events < 10 || native < 10 || events === native) {
  throw new Error("Invalid recorder bootstrap descriptors");
}
const channels = [events, native];

function integer(fd: number, offset: number, value: number): void {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(value);
  writeSync(fd, data, 0, data.length, offset);
}

function header(fd: number): number {
  const data = Buffer.alloc(slotStart);
  if (readSync(fd, data, 0, data.length, 0) !== data.length) throw new Error("Missing recorder header");
  if (data.toString("ascii", 0, 8) !== "WLCHAN02" || data.subarray(8, 24).toString("hex") !== token) {
    throw new Error("Recorder token does not match its channel");
  }
  const capacity = data.readUInt32LE(24);
  if (capacity < 1 || capacity > 130000 || data.readUInt32LE(28) !== slotBytes ||
      fstatSync(fd).size !== slotStart + capacity * slotBytes) throw new Error("Invalid recorder channel");
  return capacity;
}

function commit(fd: number, index: number, text: string): void {
  const bytes = encoder.encode(text);
  const offset = slotStart + index * slotBytes;
  integer(fd, offset + 4, bytes.length);
  writeSync(fd, bytes, 0, bytes.length, offset + 8);
  integer(fd, offset, 1);
}

const capacities = channels.map(header);
if (mode !== "not-ready") for (const fd of channels) integer(fd, 40, 1);

const check = JSON.stringify({ kind: "check", site: "g-c-check-8", tid: "1", seq: "2", ns: "1",
  scope: "0", parent: "0", value: "0", extra: "1", observationOrder: "2" }) + "\n";

if (mode === "capacity") {
  writeSync(1, JSON.stringify(capacities));
} else if (mode === "limit-probe") {
  const limits = /^Max file size\s+(\d+)\s+(\d+)/m.exec(readFileSync("/proc/self/limits", "utf8"));
  if (!limits) throw new Error("Missing inherited file size limit");
  writeSync(1, JSON.stringify({ capacities, soft: Number(limits[1]), hard: Number(limits[2]) }));
  integer(events, 32, 1);
  integer(native, 32, 1);
  commit(events, 0, "limited-event\n");
  commit(native, 0, "limited-native\n");
} else if (mode === "stdio") {
  if (readSync(0, Buffer.alloc(1), 0, 1, null) !== 0) throw new Error("Expected standard input EOF");
  writeSync(1, "output\n");
  writeSync(2, "diagnostic\n");
  integer(events, 32, 1);
  commit(events, 0, "event\n");
} else if (mode === "boundary-kill" || mode === "boundary-live") {
  integer(events, 32, 1);
  integer(native, 32, 1);
  commit(events, 0, "event-before\n");
  commit(native, 0, "native-before\n");
  integer(events, 44, 1);
  if (mode === "boundary-kill") process.kill(process.pid, "SIGKILL");
  else setInterval(() => {}, 1000);
} else if (mode === "invalid-boundary") {
  integer(events, 44, 2);
} else if (mode === "boundary-reset") {
  integer(events, 44, 1);
  setTimeout(() => { integer(events, 44, 0); process.exit(0); }, 100);
} else if (mode === "complete") {
  integer(events, 32, 2);
  integer(native, 32, 2);
  commit(events, 0, "first-event\n");
  commit(native, 0, "first-native\n");
  setTimeout(() => {
    commit(events, 1, check);
    commit(native, 1, "second-native\n");
  }, 80);
  setTimeout(() => process.exit(0), 250);
} else if (mode === "gap" || mode === "stalled-gap" || mode === "wide-gap") {
  const count = mode === "wide-gap" ? 200 : 2;
  for (const fd of channels) {
    integer(fd, 32, count);
    commit(fd, count - 1, "second\n");
  }
  if (mode === "gap") {
    setTimeout(() => { for (const fd of channels) commit(fd, 0, "first\n"); }, 80);
    setTimeout(() => process.exit(0), 250);
  }
} else if (mode === "prefix-gap" || mode === "prefix-invalid") {
  const split = check.replace("g-c-check-8", "split-check");
  const middle = Math.floor(split.length / 2);
  for (const fd of channels) integer(fd, 32, 130);
  commit(events, 0, "event-before\n");
  commit(events, 1, split.slice(0, middle));
  commit(events, 3, split.slice(middle));
  commit(events, 4, check);
  commit(events, 129, check);
  commit(native, 0, "native-before\n");
  commit(native, 129, "native-after\n");
  if (mode === "prefix-invalid") {
    integer(events, slotStart + 2 * slotBytes, 2);
    integer(native, slotStart + slotBytes, 2);
  }
} else if (mode === "many") {
  integer(events, 32, 1800);
  for (let index = 0; index < 1800; index++) {
    commit(events, index, JSON.stringify({ index, data: "x".repeat(300) }) + "\n");
  }
} else if (mode === "large-native") {
  integer(native, 32, 2100);
  for (let index = 0; index < 2100; index++) commit(native, index, "x".repeat(1023) + "\n");
} else if (mode === "sealed") {
  for (const fd of channels) {
    let protectedSize = false;
    try { ftruncateSync(fd, slotStart); }
    catch (error) { protectedSize = (error as NodeJS.ErrnoException).code === "EPERM"; }
    if (!protectedSize) throw new Error("Recorder channel permits resizing");
    integer(fd, 32, 1);
    commit(fd, 0, "sealed\n");
  }
} else if (mode === "overflow") {
  for (const fd of channels) integer(fd, 36, 1);
} else if (mode === "invalid-length") {
  for (const fd of channels) {
    integer(fd, 32, 1);
    integer(fd, slotStart + 4, 1025);
    integer(fd, slotStart, 1);
  }
} else if (mode === "invalid-header") {
  for (const fd of channels) writeSync(fd, Buffer.from("X"), 0, 1, 0);
}
