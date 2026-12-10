// Build a loader closure before the program or its constructors run

mod cache;
mod elf;
mod identity;
mod plan;
mod profile;

pub use plan::{Activation, ObjectRole, Plan, build, candidate, plan};
pub use profile::{
    InterpreterIdentity, auditor_bytes, interpreter_identity, profile_sha256, trusted_interpreter,
    trusted_launch_interpreter,
};
