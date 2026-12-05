# Native Runtime

C and Rust runtime code compiled and embedded into `wl` by `build.rs` to observe instrumented target executions.

- `recorder/` — C event & mutex recorder writing into private shared-memory channels (`witness.c`, `witness-events.c`, `transport.c`).
- `rust-runtime/` — Rust hooks (`witness.rs`) linked into instrumented Rust code.
- `generic/` — Shared C/Rust glue for mutexes, threads, barriers, and recorded checks.
- `loader-audit/` — Linux `LD_AUDIT` shared library (`observer.c`) that tracks which `.so` files load into the target.
- `worker/` — Native process-group helper (`process-owner.c`) for clean timeout and cancellation teardown.
- `capture-abi.cfg` — ABI contract shared between the LLVM pass and the C recorder.
