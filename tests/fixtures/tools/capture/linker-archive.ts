// Creates small USTAR archives for independent linker evidence checks

export function linkerArchive(entries: readonly (readonly [string, string | Uint8Array])[]): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of entries) {
    const bytes = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

export function objectArchive(name: string, content: Uint8Array): Buffer {
  const header = Buffer.alloc(60, 32);
  header.write(name, 0, "ascii");
  header.write(content.length.toString(), 48, "ascii");
  header.write("`\n", 58, "ascii");
  return Buffer.concat([Buffer.from("!<arch>\n"), header, content, Buffer.alloc(content.length % 2, 10)]);
}

export function changeTarHeader(archive: Buffer, block: number, offset: number, value: Uint8Array): void {
  const header = archive.subarray(block, block + 512);
  header.set(value, offset);
  header.fill(32, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
}
