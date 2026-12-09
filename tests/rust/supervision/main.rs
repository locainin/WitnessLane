#![deny(clippy::unwrap_used)]
#[path = "../common/cache.rs"]
pub mod test_cache;

mod cancellation;
mod capture;
mod local_files;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod process_pidfd;
