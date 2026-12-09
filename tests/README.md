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

## Conventions

- Keep tests explicit and behavior-focused inside domain files with `describe(...)` sections; avoid single-test micro-files, >800-line monoliths, dead legacy harnesses, and tautological assertions.
- Start each test file with a concise header explaining what is being tested, why it matters, and the expected contract.
- Keep Rust integration test crates free of `.unwrap()`/`.unwrap_err()` (enforced via `#![deny(clippy::unwrap_used)]` at each crate root); use descriptive `.expect(...)` / `.expect_err(...)` messages instead.
- Keep all TS fixture helpers under `tests/fixtures/{core,server,tools,web}/`, modern `recordingFormat: 1` JSON fixtures under `tests/fixtures/recordings/` (never depend on gitignored `/recordings/` dumps), and native C/Rust specimen programs under `tests/fixtures/native/<domain>/` without redundant directory-name prefixes.
- Place Playwright specs requiring a live KVM worker under `tests/e2e/live-kvm/` (`playwright.config.ts` serializes `**/live-kvm/*.spec.ts` automatically).
- Place KVM-dependent native tests under `tests/native/kvm/` so `tests/runners/test-native.ts` serializes KVM tests while sharding pure-CPU native suites in parallel.
