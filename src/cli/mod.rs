// Keeps command adapters close to the binary entry point
// Leaves reusable capture and recording work in the library components

mod arguments;
mod doctor;
mod linker;

pub use arguments::source_arguments;
pub use doctor::check_observer;
pub use linker::private_linker;
