// Preserves the public retained-recording API after the implementation moved
// New internal code should use recording::history directly

pub use crate::recording::history::{MAX_RECORDING, most_recent, state_directory};
