// Loads the C and Rust tree-sitter grammar assets
// Shares the initialized languages between parser requests
// Applies a deadline when parsing source text

import { fileURLToPath } from "node:url";
import { Language, Parser, type Tree } from "web-tree-sitter";
import { SourceError } from "../../core/source/input";

let languages: Promise<{ c: Language; rust: Language }> | undefined;
let embedded: { c: Uint8Array; rust: Uint8Array } | undefined;

// Compiled tools may provide the same pinned grammars without a repository checkout
export function configureLanguageAssets(assets: { c: Uint8Array; rust: Uint8Array }): void {
  if (languages || embedded) throw new Error("Parser language assets are already configured");
  embedded = assets;
}

export function loadLanguages(): Promise<{ c: Language; rust: Language }> {
  languages ??= (async () => {
    await Parser.init();
    const path = (name: string) => fileURLToPath(new URL(`../../../vendor/tree-sitter/tree-sitter-${name}.wasm`, import.meta.url));
    const [c, rust] = await Promise.all([Language.load(embedded?.c ?? path("c")), Language.load(embedded?.rust ?? path("rust"))]);
    return { c, rust };
  })().catch((error: unknown) => {
    languages = undefined;
    throw error;
  });
  return languages;
}

export function parseWithDeadline(parser: Parser, text: string, deadline: number): Tree {
  const expired = () => performance.now() >= deadline;
  const fail = () => new SourceError("PARSE_TIMEOUT", "Parser deadline exceeded");
  if (expired()) throw fail();
  const tree = parser.parse(text, null, { progressCallback: expired });
  if (!tree) throw fail();
  return tree;
}
