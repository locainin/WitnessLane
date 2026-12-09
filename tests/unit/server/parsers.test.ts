// What: Tests server tree-sitter parser deadline and WASM loading (Parser deadline, Parser WASM).
// Why: Protects the src/core/source/input, src/server/parsers/index invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import * as loader from "../../../src/server/parsers/loader";
import { describe, expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { Language, Parser } from "web-tree-sitter";
import { SourceError } from "../../../src/core/source/input";
import { parseSource } from "../../../src/server/parsers/index";
import { parseWithDeadline } from "../../../src/server/parsers/loader";
import { planSource } from "../../../tools/standalone/plan";

describe("Parser deadline", () => {
  const source = "int main(void) { return 0; }\n";
  const request = { source, runId: "11111111-1111-4111-8111-111111111111", inspectionId: "22222222-2222-4222-8222-222222222222" };

  test("Cancels expired parser work", async () => {
    const languages = await loader.loadLanguages();
    const parser = new Parser().setLanguage(languages.c);
    try {
      expect(() => parseWithDeadline(parser, "int main(void) {}", performance.now() - 1)).toThrow(SourceError);
    } finally { parser.delete(); }
  });

  test("Cold setup retains parse budget while expired requests stop before parsing", async () => {
    const load = loader.loadLanguages;
    await load();
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const grammar = spyOn(loader, "loadLanguages").mockImplementation(async () => { now += 1500; return load(); });
    try {
      expect((await parseSource(source, 2000)).detection.entryPoint.kind).toBe("c");
    } finally { grammar.mockRestore(); clock.mockRestore(); }

    now = 0;
    const clock2 = spyOn(performance, "now").mockImplementation(() => now);
    const grammar2 = spyOn(loader, "loadLanguages").mockImplementation(async () => { now += 2000; return load(); });
    const parse = spyOn(Parser.prototype, "parse");
    try {
      await expect(parseSource(source, 2000)).rejects.toMatchObject({ code: "PARSE_TIMEOUT" });
      expect(parse).not.toHaveBeenCalled();
      now = 0;
      expect(await planSource(request)).toMatchObject({ ok: false, code: "PARSE_TIMEOUT" });
    } finally { parse.mockRestore(); grammar2.mockRestore(); clock2.mockRestore(); }
  });

  test("Parsing respects tighter deadline and 1.4 second cap", async () => {
    await loader.loadLanguages();
    let now = -1500;
    const clock = spyOn(performance, "now").mockImplementation(() => { now += 1500; return now; });
    try {
      await expect(parseSource(source, 10_000)).rejects.toMatchObject({ code: "PARSE_TIMEOUT" });
    } finally { clock.mockRestore(); }
  });
});

describe("Parser WASM", () => {
  test("Pinned C and Rust grammar compatibility", async () => {
    await Parser.init();
    const parser = new Parser();
    try {
      parser.setLanguage(await Language.load(fileURLToPath(new URL("../../../vendor/tree-sitter/tree-sitter-c.wasm", import.meta.url))));
      const cTree = parser.parse("int main(void) { return 0; }");
      expect(cTree?.rootNode.hasError).toBe(false);
      expect(cTree?.rootNode.namedChildren[0]?.type).toBe("function_definition");
      cTree?.delete();

      parser.setLanguage(await Language.load(fileURLToPath(new URL("../../../vendor/tree-sitter/tree-sitter-rust.wasm", import.meta.url))));
      const cleanRust = parser.parse('unsafe extern "C" { fn probe(); }');
      expect(cleanRust?.rootNode.hasError).toBe(false);
      expect(cleanRust?.rootNode.namedChildren[0]?.type).toBe("foreign_mod_item");
      cleanRust?.delete();

      const safeRust = parser.parse('unsafe extern "C" { safe fn probe(); }');
      try {
        expect(safeRust?.rootNode.hasError).toBe(true);
        const body = safeRust?.rootNode.namedChildren[0]?.childForFieldName("body");
        expect(body?.namedChildren.map((node) => [node.type, node.text])).toEqual([
          ["ERROR", "safe"],
          ["function_signature_item", "fn probe();"],
        ]);
      } finally { safeRust?.delete(); }
    } finally { parser.delete(); }
  });
});
