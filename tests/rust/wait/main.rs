#![deny(clippy::unwrap_used)]
#[path = "../../../src/wait_snapshot.rs"]
mod wait_snapshot;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod snapshot;
