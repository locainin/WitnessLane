// Observe an owned Linux process while its loader is held at preinit

mod audit;
mod control;
mod elf;
pub mod maps;
mod observer;
mod paths;
mod types;
pub mod watchdog;

type Error = std::io::Error;

pub use observer::observe_subject;
pub use types::{ExpectedObject, ObjectRole, Observation, Receipt, Subject, Vdso, baseline};
