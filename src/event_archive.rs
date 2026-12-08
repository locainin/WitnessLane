// Preserves the public archive API after the implementation moved
// New internal code should use recording::archive directly

pub use crate::recording::archive::{
    ArchiveBudget, ArchiveReceipt, EventArchive, PendingArchive, PublishedArchive,
};
pub(crate) use crate::recording::archive::{ArchiveSpool, EVENT_PACKET_BYTES};
