# Pinned inputs for Cargo builds

Cargo builds use these inputs without installing JavaScript packages or using
the network. They are unchanged files from `web-tree-sitter` 0.27.2 and
`zod` 4.6.7, including each package's metadata and MIT license. The Zod set
contains only the ES modules needed by the application. `SHA256SUMS` records
the exact shipped bytes.

The package versions and npm archive integrity values are pinned in
`bun.lock`. The package regression test asks the pinned Bun version for the
Zod import closure and compares every shipped file with the locked installed
packages:

```sh
pytest tests/scripts/cargo_package.py -k test_build_inputs_match_locked_dependencies
```

After updating the locked packages, run `bun --no-install build` on
`node_modules/zod/index.js` with `--target=bun --format=esm` and `--metafile`
to obtain its input list. Copy those files, both package metadata and licenses,
and the two tree-sitter runtime files into their matching directories here.
Regenerate `SHA256SUMS` in path order and run the test above. This is a
maintainer step, not a Cargo build step. The hashes detect later changes;
they do not by themselves authenticate the upstream publisher.
