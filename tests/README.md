# Test Suite Layout

All automated tests, fixtures, and runners live under `tests/`, organized by tier and domain.

## Directory Structure

| Directory | Runner | Scope |
| --- | --- | --- |
| `tests/unit/` | `bun run test` | Unit tests by layer: `core/`, `server/`, `tools/`, `web/`, and `harness/` |
| `tests/integration/` | `bun run test` | Cross-module integration tests (build scripts, parser, source analysis, native gates, HTTP/worker server) |
| `tests/e2e/` | `bun run test:e2e` | Playwright browser specs by feature (`capture/`, `finding/`, `graph/`, `replay/`, `source/`, `workspace/`) plus `live-kvm/` |
| `tests/native/` | `bun run test:native` | CPU-parallel native suites (`compiler/`, `heap/`, `mutex/`, `qualification/`, `race/`, `recorder/`, `runtime/`, `threads/`, `waits/`) plus serialized `kvm/` |
| `tests/rust/` | `cargo test --locked` | 11 Cargo integration test binaries organized by domain |
| `tests/scripts/` | `python3 -B -m pytest tests/scripts -q` | Python tooling, packaging, asset audit, and worker supervisor tests |
| `tests/types/` | `bun run typecheck` | Compile-time TypeScript boundary contract checks (`@ts-expect-error`) |
| `tests/fixtures/` | Shared | All test fixtures: `core/` (6 domain modules), `server/`, `tools/`, `web/`, `recordings/`, `samples/` (`CinRust/`, `RustInC/`), and `native/` (`heap/`, `launch/`, `mixed/`, `mutex/`, `process/`, `race/`, `recorder/`, `review/`, `threads/`, `waits/`) |
| `tests/runners/` | Package scripts | Adaptive sharding and release-check runners (`test-unit.ts`, `test-native.ts`, `test-e2e.ts`, `release-check.ts`) |

## Commands

```bash
bun run typecheck                 # Strict TypeScript checks (including tests/types/)
bun run test                      # Unit + integration tests (use WITNESS_TEST_WORKERS=2 to cap RAM)
bun run test:e2e                  # Playwright browser + live-KVM E2E suites
bun run test:native               # Native qualification suite (requires active KVM worker)
bun run test:examples             # 50-case curated examples qualification suite
cargo test --locked               # Rust integration suites (13 domain targets)
python3 -B -m pytest tests/scripts -q # Python tooling & worker tests
bun run release:check --list      # Full release gate step list
```

## Optional model checks

Run the fifteen bounded checks from the repository root with Bun, Node and npm. The [runner](models/run.ts) invokes [TLA-ts](https://www.tla-ts.com/blog) 0.0.22 through npx with installation scripts disabled.

```bash
bun tests/models/run.ts
```

| Model | States | Property |
| --- | ---: | --- |
| [Race candidates](models/core/race/pairs.tla.ts) | 240 | Two-byte accesses must share a lifetime and overlap in either argument order to qualify |
| [Check outcomes](models/core/review/check-outcome.tla.ts) | 12 | Incomplete coverage must remain visible alongside retained findings |
| [Mutex ownership](models/core/journal/ownership.tla.ts) | 682 | With two threads and up to four try-locks or unlocks, recursive and error-checking mutexes keep the correct owner and depth |
| [Mutex handoff](models/core/journal/handoff.tla.ts) | 84 | Interleaved in-flight releases must preserve superseded owners while keeping incomplete releases out of ordering evidence |
| [Vector clocks](models/core/race/clocks.tla.ts) | 256 | For two events on each of two threads, clocks must match graph reachability and reject cyclic histories |
| [Atomic fences](models/core/race/atomic-fence.tla.ts) | 160 | Atomic and fence synchronization must bind edges to fence endpoints without ordering intervening accesses and fail closed on ambiguity or release sequences |
| [Workspace state](models/web/workspace-state.tla.ts) | 873 | Interleaved browser reads, imports, captures, retries and stale replies must refine the abstract workspace state, keep `selectedKey` valid, retire refreshes, and isolate stale responses |
| [Evidence authority](models/core/authority/Authority.tla) | 111 | Trust-boundary tiers and finding admission must match soundness policy across envelope binding, process boundaries, provenance, build proofs, launch closure, channels, and coverage gaps |
| [Heap lifetime](models/core/heap/Lifetime.tla) | 56 | Reusing an address must preserve the distinction between stale and current pointers. A failed realloc keeps the original allocation live |
| [Barrier rounds](models/core/ordering/Barrier.tla) | 56 | Multi-round and borrowed Rust barriers must keep exact cohort membership, reject unsealed overlaps and invalid serial returns, and handle storage reuse |
| [Deadlock](models/core/wait/Deadlock.tla) | 128 | Historical lock-order reversals, current blocking requests and confirmed wait cycles require different evidence |
| [Race evidence](models/core/race/Evidence.tla) | 256 | Two writes on opposite sides of a barrier are ordered. Missing coverage or a missing departure must yield an incomplete assessment |
| [Sync history](models/core/race/SyncHistory.tla) | 65 | Rwlock transfers and `pthread_once` publications must emit exact happens-before edges, keep concurrent readers unordered, and fail closed on incomplete or out-of-scope histories |
| [Capture outcomes](models/server/CaptureOutcome.tla) | 248 | Outcome classification must preserve cutoffs, prioritize qualified findings, and withhold passing verdicts when any unproved finding is present |
| [Playback controller](models/web/Playback.tla) | 799 | Playback start, tick, pause, seek, loop, speed and reset transitions must refine exact cursor, phase and loop state, prevent timer leaks, and ignore stale timers |

The first seven models import and check production TypeScript directly through TLA-ts (2,307 distinct states). For the remaining eight (1,719 distinct states), TLA-ts enumerates finite states from TLA+ and Bun verifies each one against the corresponding production module in `core/`, `server/` or `web/`. This keeps larger dependency graphs and strip-only-incompatible modules outside the TypeScript translator.

The runner rejects skipped functions and unexpected state counts. Review any changed bounds before updating the counts. These checks cover synthetic histories and specific properties. They do not exercise the LLVM pass or native capture.

## Conventions

- Keep tests explicit and behavior-focused inside domain files with `describe(...)` sections; avoid single-test micro-files, >800-line monoliths, dead legacy harnesses, and tautological assertions.
- Start each test file with a concise header explaining what is being tested, why it matters, and the expected contract.
- Keep Rust integration test crates free of `.unwrap()`/`.unwrap_err()` (enforced via `#![deny(clippy::unwrap_used)]` at each crate root); use descriptive `.expect(...)` / `.expect_err(...)` messages instead.
- Keep all TS fixture helpers under `tests/fixtures/{core,server,tools,web}/`, modern `recordingFormat: 1` JSON fixtures under `tests/fixtures/recordings/` (never depend on gitignored `/recordings/` dumps), and native C/Rust specimen programs under `tests/fixtures/native/<domain>/` without redundant directory-name prefixes.
- Place Playwright specs requiring a live KVM worker under `tests/e2e/live-kvm/` (`playwright.config.ts` serializes `**/live-kvm/*.spec.ts` automatically).
- Place KVM-dependent native tests under `tests/native/kvm/` so `tests/runners/test-native.ts` serializes KVM tests while sharding pure-CPU native suites in parallel.
