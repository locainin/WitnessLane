# Vendored Build & Parser Inputs

WitnessLane vendors a small, SHA-256 verified set of third-party assets here so `wl` can build offline and parse mixed C/Rust source reliably without relying on fragile regexes or network downloads at build time.

## Why Tree-sitter Exists Here

When you run `wl` on a mixed C/Rust file (for example, C source with embedded Rust inside `// Rust code /* ... */`, or Rust with embedded C), WitnessLane has to:

1. **Detect which language owns `main()`** and locate every embedded C or Rust unit without being fooled by comments, string literals, macros, or nested blocks.
2. **Split the file into separate C and Rust compilation units** while preserving exact byte-level line mappings back to your original source file.
3. **Locate functions, FFI declarations, mutex calls, and memory operations** accurately so runtime findings jump straight to the right source line in the viewer.

**Tree-sitter** is a real syntax-tree (AST) parser that turns raw C and Rust code into structured syntax trees. Instead of making every user compile native C/Rust Tree-sitter bindings on their machine, WitnessLane ships pre-built WebAssembly (`.wasm`) grammars that run identically everywhere.

## Contents

- **`tree-sitter/`** — Pre-compiled `tree-sitter-c.wasm` and `tree-sitter-rust.wasm` grammars (plus `SHA256SUMS` and upstream licenses), loaded by the parser and bundled into `wl`.
- **`build-inputs/`** — Pinned offline copies of `web-tree-sitter` (the WASM Tree-sitter runtime) and `zod` (schema validation for recordings and traces), verified against `vendor/build-inputs/SHA256SUMS` by `build.rs` on every build.
