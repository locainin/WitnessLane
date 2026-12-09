#![deny(clippy::unwrap_used)]
#[path = "../../../src/linker_audit/inputs.rs"]
mod inputs;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "../../../src/launch_observation/mod.rs"]
mod launch_observation;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "../../../src/process/launch.rs"]
mod launch_process;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "../../../src/prelaunch/mod.rs"]
mod prelaunch;

pub(crate) fn invalid(message: &'static str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, message)
}

mod linker_audit;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod observed_launch;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod prelaunch_closure;
