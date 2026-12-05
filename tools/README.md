# Tools

Build, instrumentation, and capture tooling used by `wl` and the isolated capture worker.

- `build-styles.ts` — Assembles the browser viewer CSS bundle.
- `standalone/` — JSON-over-stdio helper embedded into `wl` by `build.rs` for source splitting, probe planning, recording normalization, and review.
- `capture/` — Capture pipeline, process supervisor, linker audit, source preparation/AST probes (`generic/`), and the LLVM IR observer pass and Rust compiler drivers (`llvm-observer/`).
- `worker/` — Init script (`guest-init.sh`) for the isolated Linux capture guest.
