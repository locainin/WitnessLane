// Adds lightweight C and Rust colors without interpreting source as markup
// Keeps every character in the same order for selection and location lookup

const keywords = new Set(("alignas alignof auto bool break case char const continue default do double else enum extern false float for " +
  "goto if inline int long register restrict return short signed sizeof static struct switch true typedef union unsigned void volatile while " +
  "as async await crate dyn fn impl let loop match mod move mut pub ref self Self super trait type unsafe use where " +
  "abstract become box final macro override priv try typeof unsized virtual yield").split(" "));

interface Token { readonly start: number; readonly end: number; readonly kind: string }

function tokens(text: string): Token[] {
  // The excerpt is bounded, including for incomplete comments and strings
  const pattern = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|(?:br|r)(#{0,16})"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\.|[^'\\\r\n])'|\b(?:[A-Za-z_]\w*|\d[\w.]*)\b/g;
  const result: Token[] = [];
  for (const match of text.matchAll(pattern)) {
    const value = match[0];
    const kind = value.startsWith("//") || value.startsWith("/*") ? "comment"
      : value.startsWith('"') || value.startsWith("'") || /^(?:br|r)#*"/.test(value) ? "string"
      : /^[0-9]/.test(value) ? "number" : keywords.has(value) ? "keyword" : null;
    if (kind) result.push({ start: match.index, end: match.index + value.length, kind });
  }
  return result;
}

export function colorExcerpt(source: HTMLElement): void {
  const matches = tokens(source.textContent ?? "");
  if (!matches.length) return;
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let start = 0, tokenIndex = 0;
  for (const node of nodes) {
    const text = node.data, end = start + text.length;
    while (tokenIndex < matches.length && matches[tokenIndex]!.end <= start) tokenIndex++;
    if (tokenIndex === matches.length) break;
    if (matches[tokenIndex]!.start >= end) { start = end; continue; }
    const fragment = document.createDocumentFragment();
    let position = start;
    for (let i = tokenIndex; i < matches.length && matches[i]!.start < end; i++) {
      const token = matches[i]!;
      const from = Math.max(start, token.start), to = Math.min(end, token.end);
      const plain = text.slice(position - start, from - start);
      if (plain) fragment.append(document.createTextNode(plain));
      const span = document.createElement("span");
      span.className = `source-token-${token.kind}`;
      span.textContent = text.slice(from - start, to - start);
      fragment.append(span);
      position = to;
    }
    const tail = text.slice(position - start);
    if (tail) fragment.append(document.createTextNode(tail));
    node.replaceWith(fragment);
    start = end;
  }
}
