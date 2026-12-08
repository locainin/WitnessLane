// Writes and publishes bounded content-addressed evidence for a local recording

mod directory;
mod publication;
mod writer;

pub use writer::{BuildEvidenceWriter, MAX_BUILD_EVIDENCE_BYTES};
