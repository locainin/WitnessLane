# Tree-sitter grammars

These are unmodified upstream release assets, loaded locally at runtime. Their
digests and accompanying MIT license files are recorded in `SHA256SUMS`.

| Grammar | Release | Source commit | Release asset | License |
| --- | --- | --- | --- | --- |
| C | v0.24.1 | `7fa1be1b694b6e763686793d97da01f36a0e5c12` | [tree-sitter-c.wasm](https://github.com/tree-sitter/tree-sitter-c/releases/download/v0.24.1/tree-sitter-c.wasm) | [LICENSE-C](LICENSE-C) |
| Rust | v0.24.2 | `77a3747266f4d621d0757825e6b11edcbf991ca5` | [tree-sitter-rust.wasm](https://github.com/tree-sitter/tree-sitter-rust/releases/download/v0.24.2/tree-sitter-rust.wasm) | [LICENSE-RUST](LICENSE-RUST) |

The Rust digest matches the digest published with its GitHub release. The C
release does not publish a digest; the downloaded asset matches the WASM file
in the `tree-sitter-c` v0.24.1 npm package. These hashes detect later changes;
they do not independently authenticate the upstream publisher.

To restore the exact shipped binaries, download the linked assets and verify
their digests with `sha256sum -c SHA256SUMS` from this directory. To build a
grammar from its tagged sources instead, run `tree-sitter build --wasm` in the
grammar checkout with the required WASM toolchain. A local rebuild has not been
verified to be byte-for-byte identical to the upstream release asset.

The pinned `web-tree-sitter` runtime is checked against both binaries by:

```sh
bun test tests/unit/server/parsers/wasm.test.ts
```

The Rust v0.24.2 grammar recognizes `unsafe extern`, but represents the
`safe` modifier in a foreign declaration as an error node followed by the
declaration. The application must handle that specific recovery shape without
ignoring unrelated syntax errors.
