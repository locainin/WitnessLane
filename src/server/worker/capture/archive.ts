// Builds the small archive carrying a guest capture request
// Places request data at one fixed path inside the archive
// Bounds the request before writing archive entries

import { maxCaptureRequestBytes } from "../../../core/capture";

// The request archive has one fixed path, so source bytes never become filenames

function entry(name: string, mode: number, contents: Buffer): Buffer {
  const path = Buffer.from(`${name}\0`);
  const fields = [1, mode, 0, 0, 1, 0, contents.length, 0, 0, 0, 0, path.length, 0];
  const header = Buffer.from(`070701${fields.map((field) => field.toString(16).padStart(8, "0")).join("")}`);
  const namePadding = Buffer.alloc((4 - (header.length + path.length) % 4) % 4);
  const dataPadding = Buffer.alloc((4 - contents.length % 4) % 4);
  return Buffer.concat([header, path, namePadding, contents, dataPadding]);
}

export function requestArchive(json: string): Buffer {
  const bytes = Buffer.from(json);
  if (bytes.length > maxCaptureRequestBytes) throw new Error("Capture request exceeds its limit");
  return Buffer.concat([entry("request.json", 0o100644, bytes), entry("TRAILER!!!", 0, Buffer.alloc(0))]);
}
