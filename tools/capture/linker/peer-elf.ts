// Reads only the ELF64 tables needed to inspect direct peer relocations

interface Section {
  type: number;
  flags: bigint;
  address: bigint;
  offset: number;
  size: number;
  link: number;
  info: number;
  entrySize: number;
}

interface DirectRelocation {
  readonly offset: bigint;
  readonly kind: "direct" | "got";
  readonly type: "pc32" | "plt32" | "gotpcrel" | "gotpcrelx" | "rex-gotpcrelx";
}

export interface ElfSymbol {
  index: number;
  name: string;
  binding: number;
  type: number;
  visibility: number;
  section: number;
  value: bigint;
  size: bigint;
}

function invalid(): never { throw new Error("Unsupported peer ELF evidence"); }

export class PeerElf {
  readonly sections: readonly Section[];
  readonly symbols: readonly ElfSymbol[];
  private readonly data: Buffer;
  private readonly symbolTable: number;
  private readonly kind: "object" | "image";

  constructor(bytes: Uint8Array, kind: "object" | "image") {
    if (bytes.buffer instanceof SharedArrayBuffer || bytes.length < 64 || bytes.length > 512 * 1024 * 1024) invalid();
    this.data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.kind = kind;
    const data = this.data;
    if (!data.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) ||
        data.readUInt16LE(18) !== 62 || data.readUInt32LE(20) !== 1 || data.readUInt16LE(52) !== 64 ||
        data.readUInt16LE(58) !== 64 || (kind === "object" ? data.readUInt16LE(16) !== 1 :
          ![2, 3].includes(data.readUInt16LE(16)))) invalid();
    // Every table must fit inside the exact file snapshot
    const count = data.readUInt16LE(60);
    const start = this.offset(data.readBigUInt64LE(40));
    if (!count || count > 4096 || start < 64 || start + count * 64 > data.length) invalid();
    const sections: Section[] = [];
    for (let index = 0; index < count; index++) {
      const row = start + index * 64;
      const type = data.readUInt32LE(row + 4);
      const offset = this.offset(data.readBigUInt64LE(row + 24));
      const size = this.offset(data.readBigUInt64LE(row + 32));
      if (type !== 8 && offset + size > data.length) invalid();
      sections.push({ type, flags: data.readBigUInt64LE(row + 8), address: data.readBigUInt64LE(row + 16),
        offset, size, link: data.readUInt32LE(row + 40), info: data.readUInt32LE(row + 44),
        entrySize: this.offset(data.readBigUInt64LE(row + 56)) });
    }
    this.sections = sections;
    const tables = sections.flatMap((section, index) => section.type === 2 ? [index] : []);
    if (tables.length !== 1) invalid();
    this.symbolTable = tables[0]!;
    this.symbols = this.readSymbols(this.symbolTable);
  }

  private offset(value: bigint): number {
    if (value > BigInt(this.data.length)) invalid();
    return Number(value);
  }

  private readSymbols(index: number): ElfSymbol[] {
    const table = this.sections[index];
    const strings = table && this.sections[table.link];
    if (!table || !strings || strings.type !== 3 || table.entrySize !== 24 || table.size % 24 || table.size / 24 > 200_000) invalid();
    const symbols: ElfSymbol[] = [];
    // Shared string suffixes must not expand into unbounded output
    let resolvedBytes = 0;
    for (let cursor = 0; cursor < table.size; cursor += 24) {
      const row = table.offset + cursor;
      const nameOffset = this.data.readUInt32LE(row);
      if (nameOffset >= strings.size) invalid();
      const begin = strings.offset + nameOffset;
      const end = this.data.indexOf(0, begin);
      if (end < begin || end >= strings.offset + strings.size || end - begin > 4096) invalid();
      resolvedBytes += end - begin;
      if (resolvedBytes > 32 * 1024 * 1024) invalid();
      const name = this.data.toString("utf8", begin, end);
      const info = this.data[row + 4]!;
      symbols.push({ index: cursor / 24, name, binding: info >> 4, type: info & 15,
        visibility: this.data[row + 5]! & 3, section: this.data.readUInt16LE(row + 6),
        value: this.data.readBigUInt64LE(row + 8), size: this.data.readBigUInt64LE(row + 16) });
    }
    return symbols;
  }

  symbol(name: string): ElfSymbol {
    const found = this.symbols.filter((symbol) => symbol.name === name && symbol.section !== 0);
    if (found.length !== 1) invalid();
    return found[0]!;
  }

  executable(symbol: ElfSymbol): Section {
    const section = this.sections[symbol.section];
    const start = this.kind === "object" ? 0n : section?.address;
    if (!section || start === undefined || symbol.type !== 2 || !symbol.size || !(section.flags & 4n) ||
        (this.kind === "image" && !(section.flags & 2n)) || symbol.value < start || symbol.value + symbol.size > start + BigInt(section.size)) invalid();
    return section;
  }

  // Only unversioned peer definitions can establish this bounded proof
  unversioned(name: string, expected: ElfSymbol): void {
    const tables = this.sections.flatMap((section, index) => section.type === 11 ? [index] : []);
    if (tables.length > 1) invalid();
    if (!tables.length) return;
    const dynamic = this.readSymbols(tables[0]!);
    const matches = dynamic.filter((symbol) => symbol.name === name);
    if (matches.length > 1) invalid();
    if (!matches.length) return;
    const symbol = matches[0]!;
    if (symbol.section !== expected.section || symbol.value !== expected.value || symbol.type !== 2) invalid();
    const versions = this.sections.filter((section) => section.type === 0x6fffffff && section.link === tables[0]);
    if (versions.length > 1) invalid();
    if (versions.length) {
      const version = versions[0]!;
      if (version.size < (symbol.index + 1) * 2 || this.data.readUInt16LE(version.offset + symbol.index * 2) > 1) invalid();
    }
  }

  // Count all allocated references, including ones outside claimed caller functions
  allocatedReferences(target: string): number {
    const symbols = this.symbols.filter((symbol) => symbol.name === target && symbol.section === 0);
    if (symbols.length !== 1) invalid();
    // Debug-only references do not create executable paths
    let count = 0;
    for (const table of this.sections) {
      const section = this.sections[table.info];
      if (!section || !(section.flags & 2n) || ![4, 9].includes(table.type)) continue;
      if (table.type !== 4 || table.link !== this.symbolTable || table.entrySize !== 24 || table.size % 24 ||
          table.size / 24 > 200_000) invalid();
      for (let cursor = 0; cursor < table.size; cursor += 24) {
        if (Number(this.data.readBigUInt64LE(table.offset + cursor + 8) >> 32n) === symbols[0]!.index) count++;
      }
    }
    return count;
  }

  directRelocations(caller: ElfSymbol, target: string): readonly DirectRelocation[] {
    const section = this.executable(caller);
    const symbols = this.symbols.filter((symbol) => symbol.name === target && symbol.section === 0);
    if (symbols.length !== 1) invalid();
    const result: DirectRelocation[] = [];
    for (const table of this.sections) {
      if (table.type !== 4 || table.info !== caller.section) continue;
      if (table.link !== this.symbolTable || table.entrySize !== 24 || table.size % 24 || table.size / 24 > 200_000) invalid();
      for (let cursor = 0; cursor < table.size; cursor += 24) {
        const row = table.offset + cursor;
        const offset = this.data.readBigUInt64LE(row);
        const info = this.data.readBigUInt64LE(row + 8);
        if (Number(info >> 32n) !== symbols[0]!.index || offset < caller.value || offset >= caller.value + caller.size) continue;
        const type = Number(info & 0xffffffffn);
        const position = section.offset + Number(offset);
        const direct = [2, 4].includes(type) && offset >= 1n && this.data[position - 1] === 0xe8;
        const got = [9, 41, 42].includes(type) && offset >= 2n &&
          this.data[position - 2] === 0xff && this.data[position - 1] === 0x15;
        if ((!direct && !got) || this.data.readBigInt64LE(row + 16) !== -4n ||
            offset + 4n > caller.value + caller.size || offset + 4n > BigInt(section.size)) invalid();
        const relocationType = type === 2 ? "pc32" : type === 4 ? "plt32" : type === 9 ? "gotpcrel" :
          type === 41 ? "gotpcrelx" : "rex-gotpcrelx";
        result.push({ offset: offset - caller.value, kind: direct ? "direct" : "got", type: relocationType });
      }
    }
    return result;
  }

  directTarget(caller: ElfSymbol, relocation: DirectRelocation): bigint {
    const section = this.executable(caller);
    const position = caller.value - section.address + relocation.offset;
    if (position < 1n || position + 4n > BigInt(section.size)) invalid();
    const offset = section.offset + Number(position);
    const destination = caller.value + relocation.offset + 4n + BigInt(this.data.readInt32LE(offset));
    if (relocation.kind === "direct") {
      if (this.data[offset - 1] !== 0xe8) invalid();
      return destination;
    }
    // LLD can turn a GOT call into a same-size relative call
    if (position >= 2n && ["gotpcrelx", "rex-gotpcrelx"].includes(relocation.type) &&
        this.data[offset - 2] === 0x67 && this.data[offset - 1] === 0xe8) return destination;
    if (position < 2n || this.data[offset - 2] !== 0xff || this.data[offset - 1] !== 0x15) invalid();
    const slots = this.sections.filter((item) => item.type === 1 && (item.flags & 2n) && !(item.flags & 4n) &&
      destination >= item.address && destination + 8n <= item.address + BigInt(item.size));
    if (slots.length !== 1) invalid();
    // RELATIVE slots bind to this image without a dynamic symbol lookup
    let result: bigint | undefined;
    for (const table of this.sections) {
      if (table.type !== 4 || !(table.flags & 2n)) continue;
      if (table.entrySize !== 24 || table.size % 24 || table.size / 24 > 200_000) invalid();
      for (let cursor = 0; cursor < table.size; cursor += 24) {
        const row = table.offset + cursor;
        if (this.data.readBigUInt64LE(row) !== destination) continue;
        if (result !== undefined || this.data.readBigUInt64LE(row + 8) !== 8n) invalid();
        result = this.data.readBigInt64LE(row + 16);
      }
    }
    if (result === undefined) invalid();
    return result;
  }
}
