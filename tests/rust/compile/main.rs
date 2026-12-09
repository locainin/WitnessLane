#![deny(clippy::unwrap_used)]

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "../../../src/linker_audit/runner.rs"]
mod runner;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod linker_runner;
mod observer_cache;
mod observer_sources;
