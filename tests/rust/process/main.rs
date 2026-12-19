#![deny(clippy::unwrap_used)]
#![expect(
    dead_code,
    reason = "The process supervisor suite reuses selected supervisor source modules"
)]

#[path = "../../../src/recording/archive.rs"]
mod event_archive;
#[path = "../../../src/failed_checks.rs"]
mod failed_checks;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
use witnesslane::launch_observation;
#[expect(
    clippy::redundant_pub_crate,
    reason = "Included production module uses pub(crate) items"
)]
#[path = "../../../src/process.rs"]
mod process;
#[path = "../../../src/recorder_transport.rs"]
mod recorder_transport;
#[path = "../../../src/wait_snapshot.rs"]
mod wait_snapshot;

mod final_drain;
mod supervisor;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod tasks;
