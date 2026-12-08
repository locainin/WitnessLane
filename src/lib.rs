// Exposes the modules used by the WitnessLane local CLI
// Groups capture, process control, toolchain, and viewer code

extern crate self as witnesslane;

pub mod bridge;
pub mod capture;
pub mod companion_sandbox;
pub mod compile;
pub mod event_archive;
mod failed_checks;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub mod launch_observation;
pub mod linker_audit;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub mod prelaunch;
pub mod private;
pub mod process;
mod recorder_transport;
mod recording;
pub mod recordings;
pub mod source;
pub mod toolchain;
pub mod viewer;
pub mod wait_snapshot;
